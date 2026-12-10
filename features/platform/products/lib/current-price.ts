/**
 * What one unit sells for right now: the newest published price that has started,
 * has not ended and applies from a quantity of one; else the item's default price.
 * The register and the shop price a sale the same way (retailPricing).
 */
export type PricedVariant = {
  defaultPriceCents: number;
  priceEntries?: Array<{ amountCents: number; minQuantity: string; startsAt: string | null; endsAt: string | null }>;
};

export const CURRENT_PRICE_SELECTION =
  "priceEntries(where: { status: { equals: active } }, orderBy: { startsAt: desc }, take: 10) { id amountCents minQuantity startsAt endsAt priceBook { name } }";

export function currentPriceCents(variant: PricedVariant, at = Date.now()): number {
  const live = (variant.priceEntries ?? [])
    .filter(
      (entry) =>
        Number(entry.minQuantity) <= 1 &&
        (!entry.startsAt || Date.parse(entry.startsAt) <= at) &&
        (!entry.endsAt || Date.parse(entry.endsAt) > at),
    )
    .sort((left, right) => Date.parse(right.startsAt ?? "1970-01-01") - Date.parse(left.startsAt ?? "1970-01-01"));
  return live[0]?.amountCents ?? variant.defaultPriceCents;
}
