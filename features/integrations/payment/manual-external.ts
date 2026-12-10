import { verifySignedPaymentAuthority } from "./authority";
import type { PaymentProviderAdapter } from "./types";

/** A card machine with no signing key: approvals are confirmed by staff, not signed. */
export function isStandaloneTerminal(provider: { adapterKey: string; credentialReference?: string | null }): boolean {
  return provider.adapterKey === "manual_external" && !provider.credentialReference?.trim();
}

function confirmation(input: Parameters<PaymentProviderAdapter["validateExternalConfirmation"]>[0]) {
  const providerPaymentId = input.providerPaymentId.trim();
  const currencyCode = input.currencyCode.trim().toUpperCase();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{2,127}$/.test(providerPaymentId)) {
    throw new Error("External payment reference must be 3-128 safe characters");
  }
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) {
    throw new Error("External payment amount must be a positive integer number of cents");
  }
  if (!/^[A-Z]{3}$/.test(currencyCode)) {
    throw new Error("External payment currency must be a three-letter code");
  }
  const confirmation = { ...input, providerPaymentId, amountCents: input.amountCents, currencyCode };
  // A machine registered with a signing key must sign every approval. One with no
  // key stands on its own: staff confirm the approval and the card total is checked
  // against the machine's batch report when the day is reconciled.
  if (isStandaloneTerminal({ adapterKey: "manual_external", credentialReference: input.credentialReference })) {
    if (input.authorityProof.trim()) throw new Error("This card machine does not issue signed approvals");
    return confirmation;
  }
  verifySignedPaymentAuthority(confirmation);
  return confirmation;
}

export const manualExternalPaymentAdapter: PaymentProviderAdapter = {
  key: "manual_external",
  supportsWebhooks: false,
  validateExternalConfirmation: confirmation,
  validateExternalRefund: confirmation,
  verifyWebhook() {
    throw new Error("The manual external adapter does not accept webhooks");
  },
};
