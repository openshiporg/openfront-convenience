"use client";

import { useState } from "react";
import { Clock } from "lucide-react";

import type { PickupGroup } from "../lib/pickup-slots";
import type { PickupQuote } from "../actions";
import { PickupPayment } from "./PickupPayment";

export type PickupTimes = { openNow: boolean; leadMinutes: number; timeZoneName: string; groups: PickupGroup[] };

/**
 * Checkout's pickup time, then the card. While the store is open the shopper takes "as soon as
 * possible" or a later time; while it is closed the next open times are offered and the first is
 * already chosen, so an order can always be placed. The time is saved just before the card is charged.
 */
export function CheckoutPickup({ quote, total, defaultEmail, place, times, saved }: { quote: PickupQuote; total: string; defaultEmail: string; place: string; times: PickupTimes; saved: string | null }) {
  const [paying, setPaying] = useState(false);
  const all = times.groups.flatMap((group) => group.slots);
  const first = all[0]?.value ?? "";
  const canSchedule = all.length > 0;
  const savedStillOffered = Boolean(saved && all.some((slot) => slot.value === saved));
  const [later, setLater] = useState(savedStillOffered || !times.openNow);
  const [chosen, setChosen] = useState(savedStillOffered ? (saved as string) : first);
  // A time that has passed while the page was open falls back to the earliest one still offered.
  const value = all.some((slot) => slot.value === chosen) ? chosen : first;
  const scheduling = canSchedule && (later || !times.openNow);
  const group = times.groups.find((entry) => entry.slots.some((slot) => slot.value === value)) ?? times.groups[0];
  const asapText = times.leadMinutes ? `Ready in about ${times.leadMinutes} minutes` : "Ready when you get here";

  return (
    <>
      <section inert={paying} className="sf-card sf-pay sf-when" aria-labelledby="sf-when-title">
        <h2 id="sf-when-title" className="sf-section__title">
          Pickup time
        </h2>
        <p className="sf-panelr__note">
          <Clock aria-hidden="true" className="sf-icon" />
          Pickup at {place}
        </p>
        {!times.openNow ? (
          <p role="status" className="sf-when__closed">
            {canSchedule ? "The store is closed right now. Choose a pickup time and your order will be ready then." : "The store is closed right now. Your order will be ready when it opens."}
          </p>
        ) : null}
        {canSchedule ? (
          <div className="sf-when__options" role="radiogroup" aria-labelledby="sf-when-title">
            {times.openNow ? (
              <label className="sf-when__option" data-checked={!scheduling || undefined}>
                <input type="radio" name="pickupWhen" checked={!scheduling} onChange={() => setLater(false)} />
                <span>
                  <strong>As soon as possible</strong>
                  <span className="sf-muted">{asapText}</span>
                </span>
              </label>
            ) : null}
            <label className="sf-when__option" data-checked={scheduling || undefined}>
              <input type="radio" name="pickupWhen" checked={scheduling} onChange={() => setLater(true)} />
              <span>
                <strong>{times.openNow ? "Schedule for later" : "Schedule a pickup time"}</strong>
                <span className="sf-muted">Times in {times.timeZoneName}</span>
              </span>
            </label>
            {scheduling ? (
              <div className="sf-when__times">
                <div className="sf-when__days" role="tablist" aria-label="Pickup day">
                  {times.groups.map((entry) => (
                    <button
                      key={entry.label}
                      type="button"
                      role="tab"
                      aria-selected={entry.label === group?.label}
                      className="sf-chip"
                      onClick={() => {
                        if (entry.slots.some((slot) => slot.value === value)) return;
                        const current = group?.slots.find((slot) => slot.value === value);
                        const matches = entry.slots.filter((slot) => slot.localMinute === current?.localMinute);
                        // A repeated clock time has two instants. Prefer the current offset when offered.
                        const sameOffset = matches.find((slot) => slot.offsetMinutes === current?.offsetMinutes);
                        setChosen((sameOffset ?? matches[0] ?? entry.slots[0]).value);
                      }}
                    >
                      {entry.label}
                    </button>
                  ))}
                </div>
                <div className="sf-when__slots" role="radiogroup" aria-label={`Pickup time, ${group?.label ?? ""}`}>
                  {(group?.slots ?? []).map((slot) => (
                    <button key={slot.value} type="button" role="radio" aria-checked={slot.value === value} className="sf-chip sf-num" onClick={() => setChosen(slot.value)}>
                      {slot.label}
                    </button>
                  ))}
                </div>
                <p className="sf-when__picked" aria-live="polite">
                  Pickup {group?.label === "Today" || group?.label === "Tomorrow" ? group.label.toLowerCase() : `on ${group?.label ?? ""}`} at{" "}
                  <strong className="sf-num">{group?.slots.find((slot) => slot.value === value)?.label}</strong>
                </p>
              </div>
            ) : null}
          </div>
        ) : times.openNow ? (
          <p className="sf-muted">{asapText}.</p>
        ) : null}
      </section>
      <section className="sf-card sf-pay" aria-labelledby="sf-pay-title">
        <h2 id="sf-pay-title" className="sf-section__title">
          Payment
        </h2>
        <PickupPayment onSubmitting={() => setPaying(true)} quote={quote} total={total} defaultEmail={defaultEmail} scheduledFor={scheduling ? value : ""} />
      </section>
    </>
  );
}
