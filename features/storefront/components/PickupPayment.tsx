"use client";

import { useEffect, useRef, useState } from "react";
import { loadStripe, type Stripe } from "@stripe/stripe-js";
import { Elements, PaymentElement, useElements, useStripe } from "@stripe/react-stripe-js";
import { settlePickup, startPickupPayment, validatePickupQuote, type PickupQuote, type Started } from "../actions";

const review = "Your cart or prices may have changed. Review the current items and total before paying.";
const uncertain = "Payment not confirmed. Check your order with the store before trying another payment.";

// null = ordinary checkout; empty string = ambiguous return, never pick a winner.
function returnIntent() {
  const params = new URLSearchParams(window.location.search);
  for (const key of Array.from(params.keys())) {
    if (/^(checkout_ref|payment_intent|redirect_status|setup_intent)/i.test(key.trim()) &&
        !["payment_intent", "payment_intent_client_secret", "redirect_status"].includes(key)) return "";
  }
  const ids = params.getAll("payment_intent");
  const secrets = params.getAll("payment_intent_client_secret");
  const statuses = params.getAll("redirect_status");
  if (!ids.length && !secrets.length && !statuses.length) return null;
  if (ids.length !== 1 || !/^pi_[A-Za-z0-9]+$/.test(ids[0]) || secrets.length > 1 || statuses.length > 1 ||
      (statuses.length && !["succeeded", "failed", "processing", "requires_action"].includes(statuses[0])) || (secrets.length && (!secrets[0].startsWith(ids[0] + "_secret_") ||
      !/^pi_[A-Za-z0-9]+_secret_[A-Za-z0-9_-]+$/.test(secrets[0])))) return "";
  return ids[0];
}

type Props = { onSubmitting?: () => void; quote: PickupQuote; total: string; defaultEmail?: string; scheduledFor?: string };
function matches(quote: PickupQuote, payment: Started) {
  return payment.cartId === quote.cartId && payment.revision === quote.revision &&
    Number.isSafeInteger(quote.amountCents) && quote.amountCents > 0 && payment.amountCents === quote.amountCents &&
    payment.currencyCode === quote.currencyCode && !!payment.paymentId && !!payment.clientSecret && !!payment.publishableKey;
}

function PayForm({ onSubmitting, quote, total, defaultEmail = "", scheduledFor = "", payment, stop }: Props & { payment: Started; stop: (message: string) => void }) {
  const stripe = useStripe();
  const elements = useElements();
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState(defaultEmail);
  const submitting = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  async function confirmAndSettle() {
    if (!stripe || !elements || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    onSubmitting?.();
    try {
      if (returnIntent() !== null) return stop(uncertain);
      const checked = await validatePickupQuote({ ...quote, paymentId: payment.paymentId }, email, scheduledFor);
      if (!mounted.current) return;
      if (!checked.ok) return stop(checked.message || review);
      if (returnIntent() !== null || !matches(quote, payment) || !Number.isSafeInteger(checked.expiresAt) || checked.expiresAt <= Date.now()) return stop(review);
      const { error, paymentIntent } = await stripe.confirmPayment({ elements, redirect: "if_required",
        confirmParams: { return_url: window.location.origin + "/checkout" } });
      if (error) return stop(error.message || uncertain);
      if (!paymentIntent || paymentIntent.id !== payment.paymentId || !["succeeded", "processing", "requires_capture"].includes(paymentIntent.status)) return stop(uncertain);
      const settled = await settlePickup(quote.cartId, payment.paymentId, false);
      if (settled.state === "paid") return window.location.assign("/checkout/complete");
      stop(uncertain);
    } catch { stop(uncertain); }
  }

  return (
    <form onSubmit={(event) => { event.preventDefault(); void confirmAndSettle(); }} className="sf-form">
      <label className="sf-field">
        <span>Email for receipt</span>
        <input name="receiptEmail" type="email" autoComplete="email" maxLength={254} disabled={busy} value={email} onChange={(event) => setEmail(event.target.value)} />
      </label>
      <PaymentElement options={{ wallets: { link: "never" }, layout: { type: "tabs", defaultCollapsed: false } }} />
      <button className="sf-btn sf-btn--wide sf-btn--big" disabled={busy || !stripe || !elements}>{busy ? "Processing…" : "Pay " + total + " " + quote.currencyCode}</button>
    </form>
  );
}

export function PickupPayment(props: Props) {
  const { quote, total } = props;
  const [started, setStarted] = useState<Started | null>(null);
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [returned, setReturned] = useState("");
  const stripePromise = useRef<Promise<Stripe | null> | null>(null);
  const began = useRef(false);

  useEffect(() => {
    const id = returnIntent();
    if (id === null) {
      setReady(true);
      return;
    }
    // A return is not a new order. Never start or confirm from a return URL.
    if (began.current) return;
    began.current = true;
    if (!id) return setError(uncertain);
    setReturned(id);
  }, [quote.cartId]);

  function checkReturn() {
    setReturned("");
    if (!returned || returnIntent() !== returned) return setError(uncertain);
    void settlePickup(quote.cartId, returned, true).then((settled) => {
      if (settled.state === "paid") window.location.assign("/checkout/complete");
      else if (settled.received) setError("Payment received. Your order is not confirmed yet. Check with the store before paying again.");
      else setError(uncertain);
    }).catch(() => setError(uncertain));
  }

  async function begin() {
    if (!ready || began.current) return;
    if (returnIntent() !== null) return setError(uncertain);
    began.current = true;
    setReady(false);
    try {
      const result = await startPickupPayment(quote);
      if (!result.ok) return setError(result.message || review);
      if (returnIntent() !== null || !matches(quote, result.payment)) return setError(review);
      stripePromise.current = loadStripe(result.payment.publishableKey);
      if (!(await stripePromise.current)) return setError("Secure payment unavailable.");
      setStarted(result.payment);
    } catch { setError(review); }
  }

  if (error || (started && !matches(quote, started))) return (
    <div role="alert" className="sf-alert">
      <p>{error || review}</p>
      <a href="/checkout">Review current checkout</a> · <a href="/basket">Edit cart</a>
    </div>
  );
  if (returned) return <button type="button" className="sf-btn sf-btn--wide" onClick={checkReturn}>Check payment status</button>;
  if (ready) return <button type="button" className="sf-btn sf-btn--wide sf-btn--big" onClick={begin}>I reviewed {total} {quote.currencyCode} — continue to payment</button>;
  if (!started || !stripePromise.current) return <p role="status" className="sf-empty">Checking checkout…</p>;
  return (
    <Elements key={started.paymentId} stripe={stripePromise.current} options={{ clientSecret: started.clientSecret }}>
      <PayForm {...props} payment={started} stop={setError} />
    </Elements>
  );
}
