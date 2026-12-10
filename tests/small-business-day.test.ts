import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { manualExternalPaymentAdapter, isStandaloneTerminal } from "../features/integrations/payment/manual-external";
import { currentPriceCents } from "../features/platform/products/lib/current-price";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("a card machine with no signing key confirms without a signature, and refuses a made-up one", () => {
  const input = { providerPaymentId: "CARD-1A2B3C4D", amountCents: 184, currencyCode: "usd", authorityProof: "", credentialReference: "", purpose: "payment" as const };
  assert.equal(isStandaloneTerminal({ adapterKey: "manual_external", credentialReference: "" }), true);
  assert.equal(manualExternalPaymentAdapter.validateExternalConfirmation(input).currencyCode, "USD");
  assert.throws(() => manualExternalPaymentAdapter.validateExternalConfirmation({ ...input, authorityProof: "v2=1796903000." + "a".repeat(64) }), /does not issue signed approvals/);
  assert.throws(() => manualExternalPaymentAdapter.validateExternalConfirmation({ ...input, amountCents: 0 }), /positive/);
});

test("a card machine registered with a signing key still requires the signed approval", () => {
  assert.equal(isStandaloneTerminal({ adapterKey: "manual_external", credentialReference: "env://PAYMENT_TERMINAL_KEY" }), false);
  assert.equal(isStandaloneTerminal({ adapterKey: "hmac_json_v1", credentialReference: "" }), false);
  assert.throws(() => manualExternalPaymentAdapter.validateExternalConfirmation({
    providerPaymentId: "APPR-482913", amountCents: 184, currencyCode: "USD", authorityProof: "", credentialReference: "env://PAYMENT_TERMINAL_KEY", purpose: "payment",
  }), /proof is invalid/);
});

test("the price shown for an item is the published price in force, not the first price it was given", () => {
  const at = Date.parse("2026-12-10T12:00:00Z");
  const entry = (amountCents: number, startsAt: string, endsAt: string | null = null, minQuantity = "1.0000") => ({ amountCents, minQuantity, startsAt, endsAt });
  assert.equal(currentPriceCents({ defaultPriceCents: 159 }, at), 159);
  assert.equal(currentPriceCents({ defaultPriceCents: 159, priceEntries: [entry(159, "2026-12-01T00:00:00Z", "2026-12-10T03:24:00Z"), entry(169, "2026-12-10T03:24:00Z")] }, at), 169);
  // not started yet, and a 6-or-more price, do not change what one unit costs now
  assert.equal(currentPriceCents({ defaultPriceCents: 159, priceEntries: [entry(199, "2026-12-11T00:00:00Z"), entry(120, "2026-12-01T00:00:00Z", null, "6.0000")] }, at), 159);
});

test("the register asks for ID and takes card; the owner picks only the day to close", () => {
  const station = read("features/platform/pos/FastCheckoutStation.tsx");
  assert.match(station, /Date of birth on the ID/);
  assert.match(station, /Card approved/);
  assert.match(station, /idNeeded \|\|/);
  const page = read("features/platform/reconciliation/ReconciliationPage.tsx");
  assert.doesNotMatch(page, /name="periodStartedAt"|name="periodEndedAt"/);
  assert.doesNotMatch(read("features/platform/pricing/PricingPage.tsx"), /ISO \+ offset\)"\s+name="startsAt"\s+required/);
});

test("taking a sale never rewrites the request the register sent", () => {
  // The request is fingerprinted before the sale runs and kept with the audit
  // record; changing it mid-sale made the register unable to read its own result.
  const source = read("features/keystone/mutations/posOperations.ts");
  assert.doesNotMatch(source, /\btender\.(paymentProviderId|providerPaymentId)\s*=[^=]/);
  assert.match(source, /resolvedTenders\.set\(tender,/);
});
