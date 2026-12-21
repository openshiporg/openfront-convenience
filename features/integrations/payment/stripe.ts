import Stripe from "stripe";
function stripeRefundReference(id: string) {
  if (id.startsWith("pi_")) return { payment_intent: id };
  if (id.startsWith("ch_")) return { charge: id };
  throw new Error("Stripe refund requires a payment intent or charge reference");
}

const getStripeClient = () => {
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  if (!stripeKey) {
    throw new Error("Stripe secret key not configured");
  }
  return new Stripe(stripeKey);
};

export async function createPaymentFunction({ order, amount, currency, idempotencyKey }: { order: any; amount: number; currency: string; idempotencyKey?: string }) {
  const stripe = getStripeClient();

  const paymentIntent = await stripe.paymentIntents.create(
    {
      amount,
      currency: currency.toLowerCase(),
      // Card only: a bank (ACH) payment stays processing for days while the page promises pickup now.
      payment_method_types: ["card"],
      metadata: {
        orderId: order?.id || "",
        orderNumber: order?.orderNumber || "",
      },
    },
    idempotencyKey ? { idempotencyKey } : undefined
  );

  return {
    clientSecret: paymentIntent.client_secret,
    paymentIntentId: paymentIntent.id,
  };
}

export async function capturePaymentFunction({ paymentId, amount, idempotencyKey }: { paymentId: string; amount?: number; idempotencyKey?: string }) {
  const stripe = getStripeClient();

  const paymentIntent = await stripe.paymentIntents.capture(paymentId, {
    ...(amount == null ? {} : { amount_to_capture: amount }),
  }, idempotencyKey ? { idempotencyKey } : undefined);

  return {
    status: paymentIntent.status,
    amount: paymentIntent.amount_received,
    currencyCode: paymentIntent.currency.toUpperCase(),
    data: paymentIntent,
  };
}

export async function refundPaymentFunction({ paymentId, amount, idempotencyKey, refundId }: { paymentId: string; amount: number; idempotencyKey?: string; refundId?: string }) {
  const stripe = getStripeClient();

  const refund = refundId ? await stripe.refunds.retrieve(refundId) : await stripe.refunds.create(
    { ...stripeRefundReference(paymentId), amount, ...(idempotencyKey ? { metadata: { convenienceRefundKey: idempotencyKey } } : {}) },
    idempotencyKey ? { idempotencyKey } : undefined
  );

  return {
    id: refund.id,
    refundId: refund.id,
    status: refund.status,
    amount: refund.amount,
    data: refund,
  };
}

export async function getPaymentStatusFunction({ paymentId }: { paymentId: string }) {
  const stripe = getStripeClient();

  const paymentIntent = await stripe.paymentIntents.retrieve(paymentId, { expand: ["latest_charge"] });
  const charge = paymentIntent.latest_charge && typeof paymentIntent.latest_charge === "object" ? paymentIntent.latest_charge : null;
  const cardDetails = charge?.payment_method_details?.card;
  const card = cardDetails ? { brand: cardDetails.brand ?? "", last4: cardDetails.last4 ?? "" } : null;
  const refunds: Stripe.Refund[] = [];
  let refundsComplete = true;
  for await (const refund of stripe.refunds.list({ payment_intent: paymentId, limit: 100 })) {
    if (refunds.length >= 1000) { refundsComplete = false; break; }
    refunds.push(refund);
  }

  return {
    status: paymentIntent.status,
    amount: paymentIntent.status === "succeeded" ? paymentIntent.amount_received : paymentIntent.amount,
    currencyCode: paymentIntent.currency.toUpperCase(),
    card,
    refunds, refundsComplete,
    data: paymentIntent,
  };
}

export async function generatePaymentLinkFunction({ paymentId }: { paymentId: string }) {
  return `https://dashboard.stripe.com/payments/${paymentId}`;
}

export async function handleWebhookFunction({ event, headers, rawBody }: { event: any; headers: any; rawBody?: string }) {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    throw new Error("Stripe webhook secret is not configured");
  }

  const stripe = getStripeClient();

  try {
    if (!rawBody) throw new Error("Stripe webhook raw body is required");
    const stripeEvent = stripe.webhooks.constructEvent(
      rawBody,
      headers["stripe-signature"],
      webhookSecret
    );

    return {
      isValid: true,
      event: stripeEvent,
      type: stripeEvent.type,
      resource: stripeEvent.data.object,
    };
  } catch (err: any) {
    throw new Error(`Webhook signature verification failed: ${err?.message || "Unknown error"}`);
  }
}

export async function cancelPaymentFunction({ paymentId, idempotencyKey, amount, currency }: {
  paymentId: string; idempotencyKey?: string; amount?: number; currency?: string;
}) {
  const stripe = getStripeClient();
  const current = await stripe.paymentIntents.retrieve(paymentId);
  if (amount !== undefined || currency !== undefined) {
    // Pickup only: the initial observation may already be stale. Never void an authorization.
    const matches = (intent: Stripe.PaymentIntent) => typeof amount === "number" && Number.isSafeInteger(amount) && amount > 0 &&
      typeof currency === "string" && /^[A-Z]{3}$/.test(currency) && intent.id === paymentId &&
      intent.amount === amount && intent.currency === currency.toLowerCase() &&
      intent.amount_received === 0 && intent.amount_capturable === 0;
    if (!matches(current)) throw new Error("Pickup cancellation could not be verified");
    if (current.status === "canceled") return { status: "cancelled" };
    if (current.status !== "requires_payment_method") throw new Error("Pickup payment is unresolved");
    const reply = await stripe.paymentIntents.cancel(paymentId, {}, idempotencyKey ? { idempotencyKey } : undefined);
    if (reply.status !== "canceled" || !matches(reply)) throw new Error("Pickup cancellation could not be verified");
    return { status: "cancelled" };
  }
  if (current.status === "canceled") return { status: "cancelled" };
  if (current.status === "succeeded") return { status: "succeeded" };
  const cancelled = await stripe.paymentIntents.cancel(paymentId, {}, idempotencyKey ? { idempotencyKey } : undefined);
  return { status: cancelled.status === "canceled" ? "cancelled" : cancelled.status };
}
