import { randomUUID } from "node:crypto";

import { Prisma } from "@prisma/client";
import { GraphQLError } from "graphql";
import { CART_TRANSITIONS, moveStatus } from "../lib/transitionPolicy";
import type { Context } from ".keystone/types";

import { calculateLineAmounts } from "../lib/money";
import { addQuantities, compareQuantities } from "../lib/quantity";
import { assertPaymentMatches, assertPickupEligible, pickupQuoteRevision, pickupRevision } from "../lib/pickupPolicy";
import { findEffectivePriceEntry, findEffectiveTaxRate } from "../lib/retailPricing";
import {
  cancelPayment,
  createPayment,
  getPaymentStatus,
} from "../utils/paymentProviderAdapter";
import { getPublicPaymentProviderConfig, isPaymentProviderConfigured } from "../utils/paymentProviderConfig";
import { consumeInventoryLots } from "./inventoryPosting";
import { assertBasketEditProof, assertProof, currentCustomerId, ensureCustomerLoyaltyAccount, publishedStore } from "./storefrontOperations";
import { assertStorePermission, type Session } from "../access";
import { requireSession } from "./operationRunner";
import { storefrontHoursFromMetadata } from "../../storefront/lib/storefront-settings";
import { checkPickupTime, groupPickupSlots, pickupOpenNow, pickupSettingsFromMetadata, pickupSlots, timeZoneName } from "../../storefront/lib/pickup-slots";

// Online pickup orders. A storefront Cart is the order; settling it posts an
// ordinary Sale + Tender (providerPaymentId = the Stripe pi_…), so store-day
// reconciliation, tender totals and refund binding see it like any other sale.

const PROOF = /^[a-f0-9]{64}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The optional "Email for receipt": a plain address kept on the basket's metadata. It creates and links no account. */
export function normalizeReceiptEmail(value: unknown): string | null {
  if (value == null) return null;
  // BAD_USER_INPUT so the shopper sees this message instead of a masked server error.
  const invalid = () => new GraphQLError("Enter a valid email address", { extensions: { code: "BAD_USER_INPUT" } });
  if (typeof value !== "string") throw invalid();
  const email = value.trim().toLowerCase();
  if (!email) return null;
  if (email.length > 254 || !EMAIL.test(email)) throw invalid();
  return email;
}
const CART_ID = /^[a-zA-Z0-9-]{10,64}$/;

type QuoteInput = { cartId: string; token: string; amountCents: number; currencyCode: string; revision: string };
// Storefront money() renders cents / 100. Never use that label for a zero- or three-decimal currency.
function supportsCentDisplay(currency: string) {
  return /^[A-Z]{3}$/.test(currency) && new Intl.NumberFormat("en-US", { style: "currency", currency }).resolvedOptions().maximumFractionDigits === 2;
}
const REVIEW = "Basket changed. Review checkout again before paying.";

type PickupPayment = {
  providerId: string;
  paymentId: string;
  amountCents: number;
  currencyCode: string;
  revision: string;
  quoteRevision?: string; // absent on historical payments only
};

export function readPickupPayment(metadata: unknown): PickupPayment | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const value = (metadata as Record<string, unknown>).pickupPayment;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const p = value as Record<string, unknown>;
  if (
    typeof p.providerId !== "string" || typeof p.paymentId !== "string" || typeof p.currencyCode !== "string" ||
    typeof p.revision !== "string" || !Number.isSafeInteger(p.amountCents) ||
    ("quoteRevision" in p && (typeof p.quoteRevision !== "string" || !/^[a-f0-9]{64}$/.test(p.quoteRevision)))
  ) return null;
  return { providerId: p.providerId, paymentId: p.paymentId, amountCents: p.amountCents as number, currencyCode: p.currencyCode, revision: p.revision,
    ...(typeof p.quoteRevision === "string" ? { quoteRevision: p.quoteRevision } : {}) };
}

const cartLineInclude = {
  orderBy: { createdAt: "asc" as const },
  take: 51,
  include: { variant: { include: { product: { include: { taxCategory: true } } } } },
};

async function onlineProvider(db: Prisma.TransactionClient | Context["prisma"], businessId: string) {
  const providers = await db.paymentProvider.findMany({
    where: { businessId, status: "active", createPaymentFunction: "stripe" },
    take: 2,
  });
  if (providers.length !== 1) throw new Error("Online pickup payment is not available");
  const provider = providers[0];
  if (provider.adapterKey !== "stripe" || !isPaymentProviderConfigured(provider.createPaymentFunction) || provider.getPaymentStatusFunction !== "stripe" || provider.capturePaymentFunction !== "stripe") {
    throw new Error("Online pickup payment is not available");
  }
  return provider;
}

/** Re-prices every line at the live price/tax, so a stale basket is never charged. */
async function repriceCart(db: Prisma.TransactionClient, cart: { id: string; businessId: string | null; storeId: string | null; priceBookId: string | null }, store: { id: string; pricesIncludeTax: boolean }) {
  const lines = await db.cartLine.findMany({ where: { cartId: cart.id }, ...cartLineInclude });
  if (lines.length > 50) throw new Error("Basket limit reached");
  assertPickupEligible(lines);
  const at = new Date();
  for (const line of lines) {
    const variant = line.variant!;
    const product = variant.product!;
    if (variant.sellBy !== "unit") throw new Error("An item in your basket is not sold online");
    const quantity = line.quantity.toString();
    const price = cart.priceBookId
      ? await findEffectivePriceEntry(db, { businessId: cart.businessId!, priceBookId: cart.priceBookId, variantId: variant.id, quantity, at })
      : null;
    const tax = await findEffectiveTaxRate(db, { businessId: cart.businessId!, storeId: store.id, taxCategoryId: product.taxCategoryId, at });
    if (tax && tax.inclusive !== store.pricesIncludeTax) throw new Error("Item tax configuration unavailable");
    const unitPriceCents = price?.amountCents ?? variant.defaultPriceCents;
    const amounts = calculateLineAmounts({ unitPriceCents, quantity, taxRate: tax?.rate ?? 0, taxInclusive: tax?.inclusive ?? false });
    await db.cartLine.update({
      where: { id: line.id },
      data: {
        unitPriceCents, subtotalCents: amounts.subtotalCents, discountCents: amounts.discountCents,
        taxRate: tax?.rate ?? 0, taxInclusive: tax?.inclusive ?? false, taxCents: amounts.taxCents, totalCents: amounts.totalCents,
        priceBookEntryId: price?.id ?? null, priceSource: price ? "price_book" : "variant_default",
      },
    });
  }
  const sums = await db.cartLine.aggregate({ where: { cartId: cart.id }, _sum: { subtotalCents: true, taxCents: true, totalCents: true } });
  const totals = { subtotalCents: sums._sum.subtotalCents ?? 0, taxCents: sums._sum.taxCents ?? 0, totalCents: sums._sum.totalCents ?? 0 };
  await db.cart.update({ where: { id: cart.id }, data: totals });
  const fresh = await db.cartLine.findMany({ where: { cartId: cart.id }, ...cartLineInclude });
  return { lines: fresh, ...totals };
}

async function assertStock(db: Prisma.TransactionClient, store: { id: string; primaryInventoryLocationId: string | null }, lines: Awaited<ReturnType<typeof repriceCart>>["lines"]) {
  for (const line of lines) {
    const variant = line.variant!;
    if (!variant.trackInventory || variant.allowNegativeInventory) continue;
    if (!store.primaryInventoryLocationId) throw new Error("Store has no primary inventory location");
    const stock = await db.stockLevel.findUnique({ where: { lookupKey: `${store.primaryInventoryLocationId}:${variant.id}` } });
    const onHand = stock?.onHandQuantity.toString() ?? "0.0000";
    if (compareQuantities(onHand, line.quantity.toString()) < 0) throw new Error(`${line.titleSnapshot} is out of stock`);
  }
}

function checkoutMetadata(value: unknown): Record<string, unknown> {
  if (value == null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error(UNRESOLVED_PICKUP);
  return value as Record<string, unknown>;
}

// Same user → basket order as edits. Lock the cart row before reading metadata:
// retirement compares and swaps that row without taking the advisory lock.
async function lockedCheckout(db: Prisma.TransactionClient, context: Context, cartId: string, token: string) {
  const userId = await currentCustomerId(db, context, true);
  await db.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`customer-basket:${cartId}`}))::text`);
  const { business, store } = await publishedStore(db);
  await db.$queryRaw(Prisma.sql`SELECT id FROM "Cart" WHERE id = ${cartId} FOR UPDATE`);
  const cart = await db.cart.findUnique({ where: { id: cartId } });
  if (!cart || cart.businessId !== business.id || cart.storeId !== store.id || cart.status !== "open") {
    throw new Error("Basket unavailable");
  }
  assertProof(cart, token, userId);
  const meta = checkoutMetadata(cart.metadata);
  const existing = readPickupPayment(meta);
  if (("pickupPayment" in meta && !existing) || ("pickupRetired" in meta && typeof meta.pickupRetired !== "string")) {
    throw new Error(UNRESOLVED_PICKUP);
  }
  return { cart, store, meta, existing, businessId: business.id };
}

/**
 * Starts (or resumes) the Stripe payment for a basket. The charge amount is
 * always recomputed server-side from live prices, never taken from the client.
 */
export async function startStorefrontPickupPayment(_root: unknown, args: { input: QuoteInput }, context: Context) {
  const { cartId, token } = args.input;
  if (!PROOF.test(token) || !CART_ID.test(cartId)) throw new Error("Basket unavailable");
  const prepared = await context.prisma.$transaction(async (db) => {
    const { cart, store, existing, meta, businessId } = await lockedCheckout(db, context, cartId, token);
    const provider = await onlineProvider(db, businessId);
    const lines = await db.cartLine.findMany({ where: { cartId }, ...cartLineInclude });
    if (!supportsCentDisplay(cart.currencyCode)) throw new Error("Online pickup is unavailable for this currency.");
    if (store.currencyCode !== cart.currencyCode || cart.currencyCode !== args.input.currencyCode ||
        cart.totalCents !== args.input.amountCents || pickupQuoteRevision(lines, cart) !== args.input.revision) {
      throw new Error(REVIEW);
    }
    if (existing) {
      if (existing.quoteRevision !== args.input.revision || provider.id !== existing.providerId || cart.currencyCode !== existing.currencyCode ||
          cart.totalCents !== existing.amountCents || pickupRevision(lines, cart.totalCents) !== existing.revision) {
        throw new Error(UNRESOLVED_PICKUP);
      }
    }
    const priced = await repriceCart(db, cart, store);
    await assertStock(db, store, priced.lines);
    if (priced.totalCents < 50) throw new Error("Order total is too small to pay online");
    const revision = pickupRevision(priced.lines, priced.totalCents);
    const quoteRevision = pickupQuoteRevision(priced.lines, priced);
    // Roll back repricing rather than rebinding an outstanding payment to a new quote.
    if (existing && (existing.revision !== revision || existing.quoteRevision !== quoteRevision)) {
      throw new Error("Prices changed. If you have not paid, edit your cart to review the new total. Otherwise check your order with the store.");
    }
    // Commit the fresh prices for a new review, without creating a provider attempt.
    if (quoteRevision !== args.input.revision || priced.totalCents !== args.input.amountCents) return null;
    return { cart, provider, existing, revision, quoteRevision, totalCents: priced.totalCents, currencyCode: cart.currencyCode, retired: typeof meta.pickupRetired === "string" ? meta.pickupRetired : undefined };
  });

  if (!prepared) return { reviewRequired: true };
  const { cart, provider, existing, revision, quoteRevision, totalCents, currencyCode, retired } = prepared;
  // After a retired attempt the key names it, so returning to an earlier basket never replays a cancelled intent.
  const idempotencyKey = `pickup-${cart.id}-${revision.slice(0, 24)}${retired ? `-${retired}` : ""}`;
  // Never reissue a bound attempt, even after provider idempotency retention expires.
  const created: any = existing ? await resumePickup(provider, existing) : await createPayment({
    provider,
    order: { id: cart.id, orderNumber: cart.cartNumber },
    amount: totalCents,
    currency: currencyCode,
    idempotencyKey,
  });
  const paymentId = created?.paymentIntentId;
  const clientSecret = created?.clientSecret;
  if (typeof paymentId !== "string" || !/^pi_[A-Za-z0-9]+$/.test(paymentId) || typeof clientSecret !== "string" ||
      !clientSecret.startsWith(paymentId + "_secret_") || clientSecret.length <= paymentId.length + 8) {
    throw new Error("Payment could not be started");
  }
  const config = getPublicPaymentProviderConfig("stripe");
  if (!config) throw new Error("Online pickup payment is not available");
  const pickupPayment: PickupPayment = { providerId: provider.id, paymentId, amountCents: totalCents, currencyCode, revision, quoteRevision };
  // Provider I/O stays outside both transactions. A response is not permission
  // to overwrite a later edit, retirement, receipt address or winning attempt.
  await context.prisma.$transaction(async (db) => {
    const { cart: live, store, meta, existing: active } = await lockedCheckout(db, context, cartId, token);
    const lines = await db.cartLine.findMany({ where: { cartId }, ...cartLineInclude });
    assertPickupEligible(lines);
    if (live.businessId !== cart.businessId || live.storeId !== cart.storeId ||
        (await onlineProvider(db, live.businessId!)).id !== provider.id ||
        live.totalCents !== totalCents || live.currencyCode !== currencyCode || store.currencyCode !== currencyCode ||
        pickupQuoteRevision(lines, live) !== quoteRevision || (active && active.quoteRevision !== quoteRevision) ||
        pickupRevision(lines, live.totalCents) !== revision || meta.pickupRetired !== retired ||
        (existing && (!active || existing.paymentId !== paymentId)) ||
        (active && (active.paymentId !== paymentId || active.providerId !== provider.id ||
          active.revision !== revision || active.amountCents !== totalCents || active.currencyCode !== currencyCode))) {
      throw new Error("Basket changed while payment was starting. Refresh checkout.");
    }
    if (!active) await db.cart.update({ where: { id: cartId }, data: {
      metadata: { ...meta, pickupPayment } as Prisma.InputJsonValue,
    } });
  });
  return { cartId, revision: quoteRevision, clientSecret, publishableKey: config.publishableKey, paymentId, amountCents: totalCents, currencyCode };
}

// Last server check on Pay. Save both details only for the reviewed attempt.
// No provider requests, capture or confirmation happen inside this transaction.
export async function validateStorefrontPickupQuote(_root: unknown, args: { input: QuoteInput & {
  paymentId: string; email?: string | null; scheduledFor?: string | null;
} }, context: Context) {
  const { cartId, token, paymentId, amountCents, currencyCode, revision } = args.input;
  if (!PROOF.test(token) || !CART_ID.test(cartId)) throw new Error("Basket unavailable");
  const email = normalizeReceiptEmail(args.input.email);
  // Authenticate before observing. Recheck the same attempt under lock after I/O.
  const observed = await context.prisma.$transaction(async (db) => {
    const { existing, businessId } = await lockedCheckout(db, context, cartId, token);
    if (!existing || existing.paymentId !== paymentId || existing.quoteRevision !== revision ||
        existing.amountCents !== amountCents || existing.currencyCode !== currencyCode) throw new Error(REVIEW);
    return { payment: existing, provider: await onlineProvider(db, businessId) };
  });
  const status = await observePickup(observed.provider, observed.payment);
  if (status.status !== "requires_payment_method") throw new Error(UNRESOLVED_PICKUP);
  return context.prisma.$transaction(async (db) => {
    const { cart, store, existing, meta, businessId } = await lockedCheckout(db, context, cartId, token);
    if (!supportsCentDisplay(currencyCode) || !existing || !sameAttempt(existing, observed.payment) || paymentId !== existing.paymentId || amountCents !== existing.amountCents ||
        currencyCode !== existing.currencyCode || revision !== existing.quoteRevision ||
        store.currencyCode !== currencyCode || cart.currencyCode !== currencyCode || cart.totalCents !== amountCents ||
        (await onlineProvider(db, businessId)).id !== existing.providerId) throw new Error(REVIEW);
    const lines = await db.cartLine.findMany({ where: { cartId }, ...cartLineInclude });
    if (pickupQuoteRevision(lines, cart) !== revision || pickupRevision(lines, cart.totalCents) !== existing.revision) throw new Error(REVIEW);
    const priced = await repriceCart(db, cart, store);
    if (priced.totalCents !== amountCents || pickupQuoteRevision(priced.lines, priced) !== revision ||
        pickupRevision(priced.lines, priced.totalCents) !== existing.revision) {
      throw new Error("Prices changed. If you have not paid, edit your cart to review the new total. Otherwise check your order with the store.");
    }
    await assertStock(db, store, priced.lines);
    const checked = checkPickupTime(storefrontHoursFromMetadata(store.metadata), store.timezone, pickupSettingsFromMetadata(store.metadata), args.input.scheduledFor ?? null);
    if (!checked.ok) throw new GraphQLError(checked.message, { extensions: { code: "BAD_USER_INPUT" } });
    if (!cart.expiresAt || cart.expiresAt <= new Date()) throw new Error("Basket unavailable");
    const next = { ...meta };
    if (email) next.receiptEmail = email; else delete next.receiptEmail;
    await db.cart.update({ where: { id: cartId }, data: { scheduledFor: checked.scheduledFor, metadata: next as Prisma.InputJsonValue } });
    return { ok: true, expiresAt: cart.expiresAt.getTime() };
  });
}

const UNRESOLVED_PICKUP = "Payment could not be verified. Contact the store before trying another payment.";

function requirePickupProvider(provider: any, payment: PickupPayment) {
  if (!provider || provider.id !== payment.providerId || provider.status !== "active" || provider.adapterKey !== "stripe" ||
      provider.createPaymentFunction !== "stripe" || provider.getPaymentStatusFunction !== "stripe" ||
      provider.capturePaymentFunction !== "stripe") throw new Error(UNRESOLVED_PICKUP);
}

function sameAttempt(a: PickupPayment, b: PickupPayment) {
  return a.paymentId === b.paymentId && a.providerId === b.providerId && a.revision === b.revision &&
    a.quoteRevision === b.quoteRevision && a.currencyCode === b.currencyCode && a.amountCents === b.amountCents;
}

// Only complete, consistent evidence can authorize posting, retry or cancellation.
// Authorization and other pending states confer no rights, even on a money mismatch.
async function observePickup(provider: any, payment: PickupPayment) {
  requirePickupProvider(provider, payment);
  if (!/^pi_[A-Za-z0-9]+$/.test(payment.paymentId)) throw new Error(UNRESOLVED_PICKUP);
  const result: any = await getPaymentStatus({ provider, paymentId: payment.paymentId });
  const status = result?.status;
  if (["processing", "requires_action", "requires_confirmation", "requires_capture"].includes(status)) {
    return { status: "processing" as const };
  }
  const raw = result?.data;
  if (!["succeeded", "requires_payment_method", "canceled"].includes(status) ||
      !Number.isSafeInteger(payment.amountCents) || payment.amountCents <= 0 || !/^[A-Z]{3}$/.test(payment.currencyCode) ||
      result.amount !== payment.amountCents || result.currencyCode !== payment.currencyCode ||
      raw?.id !== payment.paymentId || raw.status !== status || raw.amount !== payment.amountCents ||
      raw.currency !== payment.currencyCode.toLowerCase() || raw.amount_capturable !== 0 ||
      raw.amount_received !== (status === "succeeded" ? payment.amountCents : 0)) throw new Error(UNRESOLVED_PICKUP);
  return { status: status as "succeeded" | "requires_payment_method" | "canceled", raw, card: result.card };
}

async function resumePickup(provider: any, payment: PickupPayment) {
  const result = await observePickup(provider, payment);
  if (result.status !== "requires_payment_method") throw new Error(UNRESOLVED_PICKUP);
  return { paymentIntentId: payment.paymentId, clientSecret: result.raw.client_secret };
}

async function retirePickupPayment(context: Context, cartId: string, provider: any, payment: PickupPayment) {
  const { status } = await observePickup(provider, payment);
  if (status === "succeeded") throw new Error("This basket has already been paid; it cannot be changed");
  if (status === "processing") throw new Error("Payment is processing. Wait for confirmation before editing this basket.");
  if (status === "requires_payment_method") {
    const result = await cancelPayment({ provider, paymentId: payment.paymentId, pickup: payment, idempotencyKey: `cancel-${cartId}-${payment.paymentId}` });
    if (result?.status !== "cancelled" && result?.status !== "canceled") throw new Error(UNRESOLVED_PICKUP);
  }
  const cart = await context.prisma.cart.findUnique({ where: { id: cartId }, select: { metadata: true } });
  const current = readPickupPayment(cart?.metadata);
  if (!cart || !current || !sameAttempt(current, payment)) {
    throw new Error(UNRESOLVED_PICKUP);
  }
  const { pickupPayment: _removed, ...rest } = (cart?.metadata && typeof cart.metadata === "object" && !Array.isArray(cart.metadata) ? cart.metadata : {}) as Record<string, unknown>;
  const retired = await context.prisma.cart.updateMany({
    where: { id: cartId, status: "open", metadata: { equals: cart.metadata as Prisma.InputJsonValue } },
    data: { metadata: { ...rest, pickupRetired: payment.paymentId } as Prisma.InputJsonValue },
  });
  if (retired.count !== 1) throw new Error(UNRESOLVED_PICKUP);
}

/** Saves (or clears) the optional receipt email on the guest's own open basket. */
export async function setStorefrontReceiptEmail(_root: unknown, args: { input: { cartId: string; token: string; email?: string | null } }, context: Context) {
  const { cartId, token } = args.input;
  if (!PROOF.test(token) || !CART_ID.test(cartId)) throw new Error("Basket unavailable");
  const email = normalizeReceiptEmail(args.input.email);
  await context.prisma.$transaction(async (db) => {
    const { meta } = await lockedCheckout(db, context, cartId, token);
    const next = { ...meta };
    if (email) next.receiptEmail = email; else delete next.receiptEmail;
    await db.cart.update({ where: { id: cartId }, data: { metadata: next as Prisma.InputJsonValue } });
  });
  return { ok: true };
}

/** What the checkout offers for the pickup time: "as soon as possible" while open, and the times that can be chosen. */
export function pickupTimesForStore(store: { timezone: string | null; metadata: unknown }, now = new Date()) {
  const hours = storefrontHoursFromMetadata(store.metadata);
  const settings = pickupSettingsFromMetadata(store.metadata);
  const slots = pickupSlots(hours, store.timezone, settings, now);
  return {
    openNow: pickupOpenNow(hours, store.timezone, settings, now),
    leadMinutes: settings.leadMinutes,
    timeZone: store.timezone || "UTC",
    timeZoneName: timeZoneName(store.timezone, now),
    groups: groupPickupSlots(slots, store.timezone, now),
  };
}

/**
 * Saves the pickup time on the shopper's own open basket, just before the card is charged.
 * Empty means as soon as possible, which a closed store does not take: the shopper picks a time instead.
 */
export async function setStorefrontPickupTime(_root: unknown, args: { input: { cartId: string; token: string; scheduledFor?: string | null } }, context: Context) {
  const { cartId, token } = args.input;
  if (!PROOF.test(token) || !CART_ID.test(cartId)) throw new Error("Basket unavailable");
  const userId = await currentCustomerId(context.prisma, context);
  const cart = await context.prisma.cart.findUnique({ where: { id: cartId }, include: { store: { select: { timezone: true, metadata: true } } } });
  if (!cart || !cart.store || cart.status !== "open") throw new Error("Basket unavailable");
  assertProof(cart, token, userId);
  const checked = checkPickupTime(storefrontHoursFromMetadata(cart.store.metadata), cart.store.timezone, pickupSettingsFromMetadata(cart.store.metadata), args.input.scheduledFor ?? null);
  // BAD_USER_INPUT so the shopper sees this message instead of a masked server error.
  if (!checked.ok) throw new GraphQLError(checked.message, { extensions: { code: "BAD_USER_INPUT" } });
  await context.prisma.cart.update({ where: { id: cartId }, data: { scheduledFor: checked.scheduledFor } });
  return { ok: true, scheduledFor: checked.scheduledFor?.toISOString() ?? null };
}

/** Called before any basket edit: an unpaid payment attempt is cancelled, a paid basket is frozen. */
export async function releasePickupPaymentForEdit(context: Context, cartId: string, token: string) {
  const cart = await context.prisma.cart.findUnique({ where: { id: cartId } });
  if (!cart || cart.status !== "open") return;
  assertBasketEditProof(cart, token, await currentCustomerId(context.prisma, context));
  const meta = checkoutMetadata(cart.metadata);
  if (!("pickupPayment" in meta)) return;
  const payment = readPickupPayment(meta);
  if (!payment) throw new Error(UNRESOLVED_PICKUP);
  const provider = await context.prisma.paymentProvider.findFirst({ where: { id: payment.providerId, businessId: cart.businessId ?? undefined } });
  if (!provider) throw new Error(UNRESOLVED_PICKUP);
  await retirePickupPayment(context, cartId, provider, payment);
}

type PostInput = { cartId: string; providerId: string; paymentId: string; amountCents: number; currencyCode: string; card?: { brand: string; last4: string } | null };

/**
 * Posts the paid order as a Sale + Tender. Idempotent on (provider, payment id):
 * the settle mutation and the Stripe webhook both call this and the loser reads
 * the winner's sale. Amount and currency are asserted against the cart.
 */
export async function postPickupSale(db: Prisma.TransactionClient, input: PostInput) {
  await db.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`pickup-post:${input.providerId}:${input.paymentId}`}))::text`);
  await db.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`customer-basket:${input.cartId}`}))::text`);
  const lookupKey = `${input.providerId}:${input.paymentId}`;
  const existing = await db.tender.findUnique({ where: { providerLookupKey: lookupKey }, include: { sale: true } });
  if (existing?.sale) return { sale: existing.sale, created: false };

  const cart = await db.cart.findUnique({ where: { id: input.cartId }, include: { store: true, lines: cartLineInclude } });
  if (!cart || !cart.store || !cart.businessId || !cart.storeId) throw new Error("Order not found");
  const pickup = readPickupPayment(cart.metadata);
  if (!pickup || pickup.providerId !== input.providerId || pickup.paymentId !== input.paymentId) {
    throw new Error("Payment does not belong to this order");
  }
  if (cart.status !== "open") throw new Error("Order is no longer open");
  assertPickupEligible(cart.lines);
  // Amount AND currency: recorded intent, provider result, and the cart's own total must all agree.
  assertPaymentMatches({ amountCents: pickup.amountCents, currencyCode: pickup.currencyCode }, { amountCents: input.amountCents, currencyCode: input.currencyCode });
  assertPaymentMatches({ amountCents: cart.totalCents, currencyCode: cart.currencyCode }, { amountCents: input.amountCents, currencyCode: input.currencyCode });
  if (pickupRevision(cart.lines, cart.totalCents) !== pickup.revision ||
      (pickup.quoteRevision !== undefined && pickupQuoteRevision(cart.lines, cart) !== pickup.quoteRevision)) {
    throw new Error("Basket changed after payment began");
  }

  const postingAt = new Date();
  if (await db.storeDay.findFirst({ where: { businessId: cart.businessId, storeId: cart.storeId, status: "locked", periodStartedAt: { lte: postingAt }, periodEndedAt: { gt: postingAt } }, select: { id: true } })) {
    throw new Error("Current retail posting period is locked");
  }

  const subtotalCents = cart.lines.reduce((t, l) => t + l.subtotalCents, 0);
  const discountCents = cart.lines.reduce((t, l) => t + l.discountCents, 0);
  const taxCents = cart.lines.reduce((t, l) => t + l.taxCents, 0);
  const sale = await db.sale.create({
    data: {
      businessId: cart.businessId, storeId: cart.storeId, receiptNumber: `WEB-${randomUUID()}`,
      source: "storefront", status: "completed", pickupStatus: "ready_for_pickup", currencyCode: cart.currencyCode,
      subtotalCents, discountCents, taxCents, roundingCents: 0, totalCents: cart.totalCents, refundedCents: 0,
      customerId: cart.customerId, startedAt: cart.createdAt, completedAt: postingAt,
      // The time the shopper chose at checkout. It is kept as chosen: the card is already charged.
      scheduledFor: cart.scheduledFor,
      metadata: { onlinePickup: true, cartId: cart.id },
    },
  });

  const locationId = cart.store.primaryInventoryLocationId;
  for (const [index, line] of cart.lines.entries()) {
    const variant = line.variant!;
    const product = variant.product!;
    const saleLine = await db.saleLine.create({
      data: {
        businessId: cart.businessId, storeId: cart.storeId, saleId: sale.id, lineNumber: index + 1,
        titleSnapshot: line.titleSnapshot, variantTitleSnapshot: line.variantTitleSnapshot, skuSnapshot: line.skuSnapshot,
        barcodeSnapshot: line.barcodeSnapshot,
        productSnapshot: { productId: product.id, productTitle: product.title, variantId: variant.id, returnable: product.returnable, discountable: product.discountable },
        quantity: line.quantity, unitOfMeasure: line.unitOfMeasure, unitPriceCents: line.unitPriceCents,
        subtotalCents: line.subtotalCents, discountCents: line.discountCents,
        taxCategorySnapshot: product.taxCategory?.name ?? "", taxRate: line.taxRate, taxInclusive: line.taxInclusive,
        taxCents: line.taxCents, totalCents: line.totalCents, promotionSnapshot: [],
        regulatedSaleType: "none", minimumAge: null, ageVerified: false,
        productId: product.id, variantId: variant.id,
      },
    });
    if (!variant.trackInventory || !locationId) continue;
    const stockKey = `${locationId}:${variant.id}`;
    const stock = await db.stockLevel.findUnique({ where: { lookupKey: stockKey } });
    const previous = stock?.onHandQuantity.toString() ?? "0.0000";
    const balanceAfter = addQuantities(previous, `-${line.quantity.toString()}`);
    // The customer has already paid, so a shortfall is recorded (negative balance + alert), never lost.
    const updated = stock
      ? await db.stockLevel.update({ where: { id: stock.id }, data: { onHandQuantity: balanceAfter } })
      : await db.stockLevel.create({ data: { businessId: cart.businessId, storeId: cart.storeId, locationId, variantId: variant.id, lookupKey: stockKey, onHandQuantity: balanceAfter, reservedQuantity: "0.0000", parQuantity: "0.0000", reorderPoint: "0.0000", reorderQuantity: "0.0000" } });
    if (compareQuantities(balanceAfter, "0") < 0 && !variant.allowNegativeInventory) {
      await db.operationalAlert.upsert({
        where: { fingerprint: `pickup-oversold:${sale.id}:${variant.id}` },
        update: {},
        create: {
          businessId: cart.businessId, storeId: cart.storeId, alertNumber: `ALT-${randomUUID()}`, fingerprint: `pickup-oversold:${sale.id}:${variant.id}`,
          type: "low_inventory", severity: "critical", status: "open", title: "Online pickup order exceeded stock",
          message: "A paid online pickup order needed more stock than was on hand; fulfil or refund it.", resourceType: "Sale", resourceId: sale.id, detectedAt: postingAt,
        },
      });
    }
    const segments = await consumeInventoryLots(db, { businessId: cart.businessId, storeId: cart.storeId, locationId, variantId: variant.id, quantity: line.quantity.toString() });
    let running = previous;
    for (const segment of segments) {
      running = addQuantities(running, `-${segment.quantity}`);
      await db.inventoryLedgerEntry.create({
        data: {
          businessId: cart.businessId, storeId: cart.storeId, stockLevelId: updated.id, locationId, variantId: variant.id, lotId: segment.lotId,
          type: "sale", quantityDelta: `-${segment.quantity}`, balanceAfter: running, unitCostCents: segment.unitCostCents ?? variant.costCents,
          reason: `Online pickup ${sale.receiptNumber}`, sourceType: "Sale", sourceId: sale.id, saleLineId: saleLine.id, occurredAt: postingAt,
        },
      });
    }
  }

  const tender = await db.tender.create({
    data: {
      businessId: cart.businessId, storeId: cart.storeId, saleId: sale.id, paymentProviderId: input.providerId,
      method: "credit_card", status: "captured", amountCents: input.amountCents, changeCents: 0, refundedCents: 0,
      currencyCode: cart.currencyCode.toUpperCase(), providerPaymentId: input.paymentId, providerLookupKey: lookupKey,
      processedAt: postingAt, metadata: { onlinePickup: true, cartId: cart.id },
      ...(input.card && /^\d{4}$/.test(input.card.last4) ? { cardBrand: input.card.brand.slice(0, 40), cardLast4: input.card.last4 } : {}),
    },
  });
  // A signed-in customer earns the store's points on a web order, as at the counter.
  const loyalty = cart.customerId ? await ensureCustomerLoyaltyAccount(db, cart.businessId, cart.customerId) : null;
  if (loyalty) {
    await db.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`loyalty:${loyalty.account.id}`}))::text`);
    const account = await db.loyaltyAccount.findUniqueOrThrow({ where: { id: loyalty.account.id } });
    const points = Math.floor((cart.totalCents * (loyalty.program.pointsPerDollar ?? 0)) / 100);
    const balanceAfter = (account.pointsBalance ?? 0) + points;
    if (points > 0) {
      await db.loyaltyLedgerEntry.create({
        data: {
          businessId: cart.businessId, storeId: cart.storeId, accountId: account.id, type: "earned", pointsDelta: points, balanceAfter,
          description: `Points earned on ${sale.receiptNumber}`, saleId: sale.id, occurredAt: postingAt,
          expiresAt: loyalty.program.pointsExpireAfterDays ? new Date(postingAt.getTime() + loyalty.program.pointsExpireAfterDays * 86_400_000) : null,
        },
      });
    }
    await db.loyaltyAccount.update({
      where: { id: account.id },
      data: { pointsBalance: balanceAfter, lifetimePoints: (account.lifetimePoints ?? 0) + points, firstVisitAt: account.firstVisitAt ?? postingAt, lastVisitAt: postingAt },
    });
    await db.sale.update({ where: { id: sale.id }, data: { loyaltyAccountId: account.id } });
  }
  await moveStatus(db.cart, CART_TRANSITIONS, { id: cart.id }, cart.status, "converted", { saleId: sale.id }, "Cart");
  await db.auditEvent.create({
    data: {
      businessId: cart.businessId, storeId: cart.storeId, eventNumber: randomUUID(), action: "pickup.order.paid", resourceType: "Sale", resourceId: sale.id,
      result: "succeeded", actorType: "integration", occurredAt: postingAt, metadata: { tenderId: tender.id, providerId: input.providerId },
    },
  });
  return { sale, created: true };
}

/** Confirms with the provider, then posts the order. Safe to call repeatedly. */
export async function settleStorefrontPickup(_root: unknown, args: { input: { cartId: string; token: string; paymentId: string; observeOnly?: boolean | null } }, context: Context) {
  const { cartId, token } = args.input;
  if (!PROOF.test(token) || !CART_ID.test(cartId)) throw new Error("Basket unavailable");
  const userId = await currentCustomerId(context.prisma, context);
  const cart = await context.prisma.cart.findUnique({ where: { id: cartId } });
  if (!cart) throw new Error("Basket unavailable");
  // Proof is checked against the stored digest, also for an already-converted order.
  assertProofAllowingConverted(cart, token, userId);
  if (!args.input.paymentId || readPickupPayment(cart.metadata)?.paymentId !== args.input.paymentId) throw new Error(REVIEW);
  if (cart.status === "converted" && cart.saleId) {
    const sale = await context.prisma.sale.findUnique({ where: { id: cart.saleId }, select: { id: true, receiptNumber: true, pickupStatus: true } });
    if (sale) return { state: "paid", saleId: sale.id, receiptNumber: sale.receiptNumber, pickupStatus: sale.pickupStatus };
  }
  const payment = readPickupPayment(cart.metadata);
  if (!payment || cart.status !== "open") throw new Error("There is no payment to confirm");
  const provider = await context.prisma.paymentProvider.findFirst({ where: { id: payment.providerId, businessId: cart.businessId ?? undefined, status: "active" } });
  if (!provider) throw new Error("Online pickup payment is not available");

  if (args.input.observeOnly !== false) {
    // A return-page status check cannot post a sale or send receipts either.
    const { status } = await observePickup(provider, payment);
    return { state: status === "canceled" || status === "requires_payment_method" ? "unpaid" : "processing", received: status === "succeeded" };
  }
  const settled = await settlePaidPickup(context, cart, provider, payment);
  if (settled.state !== "paid") return settled;
  if (settled.created) {
    const { sendConfirmationAfterCommit } = await import("../lib/orderConfirmation");
    await sendConfirmationAfterCommit(context.prisma, settled.sale.id, { cartId, token });
  }
  return { state: "paid", saleId: settled.sale.id, receiptNumber: settled.sale.receiptNumber, pickupStatus: settled.sale.pickupStatus };
}

/**
 * Asks the provider whether the payment went through and, if it did, posts the order.
 * Post-confirmation and the reconcile below share it, so both post the same way (idempotent on the payment id).
 */
async function settlePaidPickup(context: Context, cart: { id: string }, provider: any, payment: PickupPayment) {
  const status = await observePickup(provider, payment);
  if (status.status === "processing") return { state: "processing" as const };
  if (status.status !== "succeeded") return { state: "unpaid" as const, status: status.status };

  const result = await context.prisma.$transaction(
    (db) => postPickupSale(db, { cartId: cart.id, providerId: provider.id, paymentId: payment.paymentId, amountCents: payment.amountCents, currencyCode: payment.currencyCode, card: status.card }),
    // Posting writes the sale, lines, tender, stock moves and audit in one go; allow for a remote database.
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 10_000, timeout: 30_000 },
  );
  return { state: "paid" as const, ...result };
}

const RECONCILE_EVERY_MS = 60_000;
let lastReconcile = 0;
let reconciling: Promise<void> | null = null;

/**
 * Posts web orders that were paid but whose buyer closed the tab before the return page ran.
 * This site has no Stripe webhook endpoint (the shared test account is full), so the check
 * runs on the requests that read orders (shop and dashboard pages), at most once a minute.
 * No timer or worker: nothing runs unless someone touches the site.
 */
export async function reconcileOpenPickupPayments(context: Context): Promise<void> {
  if (reconciling) return reconciling;
  if (Date.now() - lastReconcile < RECONCILE_EVERY_MS) return;
  lastReconcile = Date.now();
  reconciling = (async () => {
    const carts = await context.prisma.cart.findMany({
      where: {
        source: "storefront",
        status: "open",
        saleId: null,
        updatedAt: { gt: new Date(Date.now() - 2 * 86_400_000) },
        metadata: { path: ["pickupPayment", "paymentId"], string_starts_with: "pi_" },
      },
      select: { id: true, businessId: true, metadata: true },
      orderBy: { updatedAt: "desc" },
      take: 20,
    });
    for (const cart of carts) {
      const payment = readPickupPayment(cart.metadata);
      if (!payment) continue;
      try {
        const provider = await context.prisma.paymentProvider.findFirst({ where: { id: payment.providerId, businessId: cart.businessId ?? undefined, status: "active" } });
        if (!provider) continue;
        const settled = await settlePaidPickup(context, cart, provider, payment);
        if (settled.state === "paid" && settled.created) {
          const { sendConfirmationAfterCommit } = await import("../lib/orderConfirmation");
          await sendConfirmationAfterCommit(context.prisma, settled.sale.id);
        }
      } catch (error) {
        console.error("pickup reconcile", cart.id, error instanceof Error ? error.message : error);
      }
    }
  })().finally(() => { reconciling = null; });
  return reconciling;
}

function assertProofAllowingConverted(cart: Parameters<typeof assertProof>[0] & { status: string }, token: string, userId?: string) {
  if (cart.status === "converted") {
    // Expiry only bounds an open basket; a paid order stays readable by its proof holder.
    assertProof({ ...cart, expiresAt: new Date(Date.now() + 60_000) }, token, userId);
    return;
  }
  assertProof(cart, token, userId);
}

/** The order status page: only the proof holder (or signed-in owner) can read it. */
export async function storefrontPickupOrder(_root: unknown, args: { cartId: string; token: string }, context: Context) {
  if (!PROOF.test(args.token) || !CART_ID.test(args.cartId)) return null;
  const userId = await currentCustomerId(context.prisma, context);
  const cart = await context.prisma.cart.findUnique({ where: { id: args.cartId } });
  if (!cart) return null;
  try { assertProofAllowingConverted(cart, args.token, userId); } catch { return null; }
  if (!cart.saleId) return null;
  const sale = await context.prisma.sale.findUnique({
    where: { id: cart.saleId },
    select: { id: true, receiptNumber: true, status: true, pickupStatus: true, scheduledFor: true, currencyCode: true, totalCents: true, subtotalCents: true, refundedCents: true, taxCents: true, completedAt: true, lines: { select: { titleSnapshot: true, variantTitleSnapshot: true, quantity: true, subtotalCents: true, totalCents: true }, orderBy: { lineNumber: "asc" }, take: 100 } },
  });
  if (!sale) return null;
  return { ...sale, scheduledFor: sale.scheduledFor?.toISOString() ?? null, completedAt: sale.completedAt?.toISOString() ?? null, lines: sale.lines.map((line) => ({ ...line, quantity: line.quantity.toString() })) };
}

/** Staff hand an online pickup order over at the counter. Only a paid, ready order moves; repeating is a no-op. */
export async function markSalePickedUp(_root: unknown, args: { saleId: string }, context: Context) {
  const session = requireSession(context) as Session;
  const sale = await context.prisma.sale.findUnique({ where: { id: args.saleId }, select: { id: true, businessId: true, storeId: true, pickupStatus: true, status: true } });
  if (!sale?.businessId || !sale.storeId) throw new GraphQLError("Sale not found");
  assertStorePermission(session, sale.businessId, sale.storeId, "canManageSales");
  if (sale.pickupStatus === "picked_up") return { saleId: sale.id, pickupStatus: "picked_up" };
  if (sale.pickupStatus !== "ready_for_pickup" || sale.status !== "completed") throw new GraphQLError("Only a paid order waiting for pickup can be handed over");
  const updated = await context.prisma.sale.updateMany({ where: { id: sale.id, pickupStatus: "ready_for_pickup", status: "completed" }, data: { pickupStatus: "picked_up" } });
  if (!updated.count) throw new GraphQLError("This order changed; refresh and try again");
  return { saleId: sale.id, pickupStatus: "picked_up" };
}
