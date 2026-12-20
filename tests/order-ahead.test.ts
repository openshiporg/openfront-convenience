// Order ahead: the pickup times a shopper is offered, and what the server accepts.
// Run: npx tsx --test tests/order-ahead.test.ts
import test from "node:test";
import assert from "node:assert/strict";

import { checkPickupTime, groupPickupSlots, hoursWithClosedDates, parseClosedDates, pickupOpenNow, pickupSettingsFromMetadata, pickupSlots, pickupTimeLabel } from "../features/storefront/lib/pickup-slots";

const zone = "America/New_York";
const hours = { monday: "6am – 10pm", tuesday: "6am – 10pm", wednesday: "6am – 10pm", thursday: "6am – 10pm", friday: "6am – 10pm", saturday: "7am – 10pm", sunday: "Closed" };
const settings = { leadMinutes: 15, closedDates: [] as string[] };
// Monday 30 Nov 2026, New York is UTC-5.
const at = (iso: string) => new Date(iso);
const local = (slot: Date) => new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short", hour: "numeric", minute: "2-digit" }).format(slot);

test("open store: as soon as possible, and later times today and on other days", () => {
  const now = at("2026-11-30T19:32:00Z"); // 2:32 pm
  assert.equal(pickupOpenNow(hours, zone, settings, now), true);
  const slots = pickupSlots(hours, zone, settings, now);
  assert.equal(local(slots[0]), "Mon 3:00 PM"); // 2:47 pm rounded up to the quarter hour
  assert.equal(local(slots.filter((slot) => local(slot).startsWith("Mon")).at(-1)!), "Mon 9:45 PM"); // never at or after closing
  const groups = groupPickupSlots(slots, zone, now);
  assert.deepEqual(groups.slice(0, 2).map((group) => group.label), ["Today", "Tomorrow"]);
  assert.equal(groups[1].slots[0].label, "6:15 AM"); // lead time after the doors open
  assert.ok(groups.length >= 5 && !groups.some((group) => group.label.startsWith("Sun")), "Sunday is closed, the other days are offered");
  assert.deepEqual(checkPickupTime(hours, zone, settings, "", now), { ok: true, scheduledFor: null });
  assert.equal(checkPickupTime(hours, zone, settings, slots[5].toISOString(), now).ok, true);
});

test("closed store: no ASAP, the next open times are offered and accepted", () => {
  const now = at("2026-12-01T04:30:00Z"); // Monday 11:30 pm
  assert.equal(pickupOpenNow(hours, zone, settings, now), false);
  const slots = pickupSlots(hours, zone, settings, now);
  assert.equal(local(slots[0]), "Tue 6:15 AM");
  assert.equal(pickupTimeLabel(slots[0], zone, now), "Tomorrow 6:15 AM");
  const asap = checkPickupTime(hours, zone, settings, null, now);
  assert.equal(asap.ok, false);
  assert.match((asap as { message: string }).message, /Choose a pickup time/);
  assert.equal(checkPickupTime(hours, zone, settings, slots[0].toISOString(), now).ok, true);
});

test("a time off the grid, outside hours, in the past or too far ahead is refused; a just-passed first slot gets a short grace", () => {
  const now = at("2026-11-30T19:32:00Z");
  for (const value of ["2026-11-30T20:07:00.000Z", "2026-12-01T08:00:00.000Z", "2026-11-30T19:00:00.000Z", "2026-12-20T17:00:00.000Z", "nonsense"]) {
    assert.equal(checkPickupTime(hours, zone, settings, value, now).ok, false, value);
  }
  // 2:45 pm was offered at 2:25 pm; at 2:32 pm it is inside the lead time but still accepted.
  assert.equal(checkPickupTime(hours, zone, settings, "2026-11-30T19:45:00.000Z", now).ok, true);
});

test("closed dates: no times that day, the store reads closed, the week shows it", () => {
  const holiday = { leadMinutes: 15, closedDates: ["2026-12-01"] };
  const now = at("2026-12-01T15:00:00Z"); // Tuesday 10 am, a closed date
  assert.equal(pickupOpenNow(hours, zone, holiday, now), false);
  assert.equal(local(pickupSlots(hours, zone, holiday, now)[0]), "Wed 6:15 AM");
  assert.equal(hoursWithClosedDates(hours, zone, holiday, now).tuesday, "Closed");
  assert.equal(hoursWithClosedDates(hours, zone, settings, now).tuesday, "6am – 10pm");
});

test("late hours past midnight and 24-hour stores", () => {
  const late = { ...hours, friday: "6pm – 2am", saturday: "Closed" };
  const now = at("2026-12-05T06:10:00Z"); // Saturday 1:10 am, still Friday's hours
  assert.equal(pickupOpenNow(late, zone, settings, now), true);
  assert.equal(local(pickupSlots(late, zone, settings, now)[0]), "Sat 1:30 AM");
  const always = Object.fromEntries(Object.keys(hours).map((day) => [day, "24 hours"]));
  assert.ok(pickupSlots(always, zone, settings, now).length > 600);
});

test("a store with no readable hours keeps taking ASAP orders and offers no times", () => {
  const now = at("2026-11-30T19:32:00Z");
  assert.equal(pickupOpenNow({}, zone, settings, now), true);
  assert.deepEqual(pickupSlots({}, zone, settings, now), []);
  assert.deepEqual(checkPickupTime({}, zone, settings, "", now), { ok: true, scheduledFor: null });
});

test("settings: defaults, bounds and closed-date parsing", () => {
  assert.deepEqual(pickupSettingsFromMetadata(null), { leadMinutes: 15, closedDates: [] });
  assert.deepEqual(pickupSettingsFromMetadata({ pickup: { leadMinutes: 30, closedDates: ["2026-12-25"] } }), { leadMinutes: 30, closedDates: ["2026-12-25"] });
  assert.equal(pickupSettingsFromMetadata({ pickup: { leadMinutes: 999 } }).leadMinutes, 15);
  assert.deepEqual(parseClosedDates("2027-01-01, 2026-12-25\n2026-12-25"), ["2026-12-25", "2027-01-01"]);
  assert.equal(parseClosedDates("12/25/2026"), null);
  assert.equal(parseClosedDates("2026-02-30"), null);
  assert.deepEqual(parseClosedDates(""), []);
});

test("repeated pickup clocks distinguish both offsets without changing slot values", () => {
  const slots = [at("2026-11-01T05:30Z"), at("2026-11-01T06:30Z"), at("2026-11-01T07:30Z")];
  const [group] = groupPickupSlots(slots, zone, slots[0]);
  assert.deepEqual(group.slots.map(s => s.value), slots.map(s => s.toISOString()));
  assert.match(group.slots[0].label, /GMT-4$/);
  assert.match(group.slots[1].label, /GMT-5$/);
  assert.equal(group.slots[2].label, "2:30 AM");
});

test("the same pickup clock on different days needs no offset", () => {
  const slots = [at("2026-11-02T06:30Z"), at("2026-11-03T06:30Z")];
  const groups = groupPickupSlots(slots, zone, slots[0]);
  assert.deepEqual(groups.map(g => g.slots[0].label), ["1:30 AM", "1:30 AM"]);
});

test("a short Sunday is still tomorrow late on Saturday, not Monday", () => {
  const now = at("2026-03-08T04:30Z");
  assert.equal(pickupTimeLabel(at("2026-03-08T16:00Z"), zone, now), "Tomorrow 12:00 PM");
  assert.equal(pickupTimeLabel(at("2026-03-09T16:00Z"), zone, now), "Mon, Mar 9 12:00 PM");
});

test("a long Sunday still has Monday as tomorrow", () => {
  assert.equal(pickupTimeLabel(at("2026-11-02T17:00Z"), zone, at("2026-11-01T04:30Z")), "Tomorrow 12:00 PM");
});

test("seven store dates include the short day but not next Saturday", () => {
  const open = { ...hours, sunday: "7am – 10pm" };
  const result = hoursWithClosedDates(open, zone, { ...settings, closedDates: ["2026-03-08", "2026-03-14"] }, at("2026-03-08T04:30Z"));
  assert.equal(result.sunday, "Closed");
  assert.equal(result.saturday, open.saturday);
  assert.equal(open.sunday, "7am – 10pm");
});

test("seven store dates include Saturday after a long Sunday", () => {
  assert.equal(hoursWithClosedDates(hours, zone, { ...settings, closedDates: ["2026-11-07"] }, at("2026-11-01T04:30Z")).saturday, "Closed");
});
