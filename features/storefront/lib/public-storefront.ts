import "server-only";

import { connection } from "next/server";
import { cache } from "react";

import { keystoneContext } from "@/features/keystone/context";
import {
  conveniencePublicStorefrontProjection,
  type PublicStorefrontProjection,
} from "@/features/keystone/mutations/publicStorefrontProjection";
import { pickupTimesForStore, reconcileOpenPickupPayments } from "@/features/keystone/mutations/pickupOperations";
import { publishedStore } from "@/features/keystone/mutations/storefrontOperations";

export const getPublicStorefrontProjection = cache(
  async (): Promise<PublicStorefrontProjection> => {
    // Request time only: the database isn't reachable during `next build`, and a
    // prerendered page would bake in whatever the build saw.
    await connection();
    // Paid web orders whose buyer closed the tab are posted here (at most once a minute, never blocking the page).
    void reconcileOpenPickupPayments(keystoneContext.sudo()).catch(() => undefined);
    try {
      return await conveniencePublicStorefrontProjection(
        null,
        {},
        keystoneContext,
      );
    } catch (error) {
      console.error("Public storefront projection failed", {
        kind: error instanceof Error ? error.name : "unknown",
      });
      return {
        state: "unavailable",
        identity: null,
        location: null,
        categories: [],
        fuelPrices: [],
      };
    }
  },
);

/** What checkout offers for the pickup time, worked out on this request from the store's hours and clock. */
export const getPickupTimes = cache(async () => {
  await connection();
  try {
    const { store } = await publishedStore(keystoneContext.sudo().prisma);
    return pickupTimesForStore(store);
  } catch {
    // No published store: checkout redirects before this matters.
    return { openNow: true, leadMinutes: 0, timeZone: "UTC", timeZoneName: "UTC", groups: [] };
  }
});
