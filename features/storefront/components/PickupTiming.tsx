"use client";

import { useSyncExternalStore } from "react";

import { openStatus } from "../lib/open-now";
import { pickupTimeFull, pickupTimeLabel } from "../lib/pickup-slots";
import type { StorefrontDay } from "../lib/storefront-settings";

type Hours = Partial<Record<StorefrontDay, string>>;

const subscribe = (notify: () => void) => {
  const timer = window.setInterval(notify, 60_000);
  return () => window.clearInterval(timer);
};
const minuteNow = () => Math.floor(Date.now() / 60_000);

/** "opens 6am" / "opens tomorrow 6am" while the store is closed; null when open or the hours can't be read. */
export function useOpensAt(hours: Hours | undefined, timeZone?: string | null): string | null {
  const minute = useSyncExternalStore(subscribe, minuteNow, () => null);
  if (minute === null || !hours) return null;
  const status = openStatus(hours, timeZone, new Date(minute * 60_000));
  if (!status || status.open) return null;
  return status.label.startsWith("Closed · ") ? status.label.slice("Closed · ".length) : null;
}

/**
 * Where an online order is collected. When the store is closed the shopper is told
 * the order can still be placed for a time they choose at checkout, the way Toast
 * and Square keep taking orders ahead outside opening hours.
 */
export function PickupWhen({ place, hours, timeZone, prefix = "Pick up at" }: { place: string; hours?: Hours; timeZone?: string | null; prefix?: string }) {
  const opens = useOpensAt(hours, timeZone);
  return (
    <>
      {prefix} {place}
      {opens ? <> · closed now, {opens}. Choose a pickup time at checkout</> : null}
    </>
  );
}

/** "Tomorrow 9:15 AM" while that reads right, the full date before the page has a clock. */
export function PickupTimeText({ at, timeZone }: { at: string; timeZone?: string | null }) {
  const minute = useSyncExternalStore(subscribe, minuteNow, () => null);
  return <>{minute === null ? pickupTimeFull(at, timeZone) : pickupTimeLabel(at, timeZone, new Date(minute * 60_000))}</>;
}

/** The order state on the confirmation page: "Pickup tomorrow 9:15 AM", "Ready for pickup", or "Ready when the store opens 6am". */
export function PickupState({ pickedUp, closedLabel, hours, timeZone, scheduledFor }: { pickedUp: boolean; closedLabel?: string; hours?: Hours; timeZone?: string | null; scheduledFor?: string | null }) {
  const opens = useOpensAt(hours, timeZone);
  if (scheduledFor && !closedLabel && !pickedUp) {
    return (
      <span className="sf-state">
        <span className="sf-dot" data-tone="ok" aria-hidden="true" />
        <span>
          Pickup <PickupTimeText at={scheduledFor} timeZone={timeZone} />
        </span>
      </span>
    );
  }
  if (closedLabel) {
    return (
      <span className="sf-state">
        <span className="sf-dot" data-tone="muted" aria-hidden="true" />
        {closedLabel}
      </span>
    );
  }
  const label = pickedUp ? "Collected" : opens ? `Ready when the store ${opens}` : "Ready for pickup";
  return (
    <span className="sf-state">
      <span className="sf-dot" data-tone={pickedUp ? "muted" : opens ? "warn" : "ok"} aria-hidden="true" />
      {label}
    </span>
  );
}
