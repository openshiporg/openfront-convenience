// Order ahead for online pickup, the way Toast, Square and 7NOW offer it: "as soon as possible"
// while the store is open, or a 15-minute pickup time inside opening hours, after the store's
// lead time, on any of the next seven days. When the store is closed the first open times are
// offered instead of a dead end. Pure: the server builds and checks the list, the page shows it.

import { parseHours } from "./open-now";
import { STOREFRONT_DAYS, type StorefrontDay } from "./storefront-settings";

export const SLOT_MINUTES = 15;
export const DEFAULT_PICKUP_LEAD_MINUTES = 15;
export const PICKUP_LEAD_LIMITS = { min: 0, max: 240 };
/** Today plus the next six days: every weekday is offered once. */
export const PICKUP_DAYS = 7;
const MAX_CLOSED_DATES = 60;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

type Hours = Partial<Record<StorefrontDay, string>>;
export type PickupSettings = { leadMinutes: number; closedDates: string[] };

/** "2026-12-25, 2027-01-01" (commas, spaces or new lines) to sorted real calendar dates; null when any entry is not one. */
export function parseClosedDates(value: unknown): string[] | null {
  const entries = Array.isArray(value) ? value.map(String) : String(value ?? "").split(/[\s,;]+/);
  const dates = new Set<string>();
  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry) continue;
    if (!DATE.test(entry)) return null;
    const [year, month, day] = entry.split("-").map(Number);
    const check = new Date(Date.UTC(year, month - 1, day));
    if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
    dates.add(entry);
  }
  return dates.size > MAX_CLOSED_DATES ? null : [...dates].sort();
}

export function pickupSettingsFromMetadata(metadata: unknown): PickupSettings {
  const source = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? (metadata as Record<string, unknown>).pickup : null;
  const pickup = source && typeof source === "object" && !Array.isArray(source) ? (source as Record<string, unknown>) : {};
  const lead = Number(pickup.leadMinutes);
  return {
    leadMinutes: Number.isInteger(lead) && lead >= PICKUP_LEAD_LIMITS.min && lead <= PICKUP_LEAD_LIMITS.max ? lead : DEFAULT_PICKUP_LEAD_MINUTES,
    closedDates: parseClosedDates(pickup.closedDates) ?? [],
  };
}

export function mergePickupSettingsMetadata(metadata: unknown, pickup: PickupSettings): Record<string, unknown> {
  const current = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? (metadata as Record<string, unknown>) : {};
  return { ...current, pickup: { leadMinutes: pickup.leadMinutes, closedDates: pickup.closedDates } };
}

function safeZone(timeZone?: string | null) {
  try {
    if (timeZone) {
      new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
      return timeZone;
    }
  } catch {
    // An invalid saved zone falls back to UTC rather than the server's own zone.
  }
  return "UTC";
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function clockReader(timeZone: string) {
  const formatter = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return (at: Date) => {
    const parts = Object.fromEntries(formatter.formatToParts(at).map((part) => [part.type, part.value]));
    return { date: `${parts.year}-${parts.month}-${parts.day}`, day: Math.max(0, WEEKDAYS.indexOf(parts.weekday)), minutes: Number(parts.hour) * 60 + Number(parts.minute) };
  };
}

const previousDate = (date: string) => {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
};

/** Whether the doors are open at this store-local date, weekday and minute. A closed date overrides the weekly hours. */
function openAt(hours: Hours, closed: Set<string>, clock: { date: string; day: number; minutes: number }) {
  const today = closed.has(clock.date) ? null : parseHours(hours[STOREFRONT_DAYS[clock.day]] ?? "");
  if (today?.kind === "always") return true;
  if (today?.kind === "range" && clock.minutes >= today.open && clock.minutes < today.close) return true;
  // Last night's hours that run past midnight ("6pm – 2am").
  const yesterday = closed.has(previousDate(clock.date)) ? null : parseHours(hours[STOREFRONT_DAYS[(clock.day + 6) % 7]] ?? "");
  return yesterday?.kind === "range" && yesterday.close > 1440 && clock.minutes < yesterday.close - 1440;
}

/** Whether any day has hours the store typed in a form we can read. Without them no times can be offered. */
export function hasReadableHours(hours: Hours | null | undefined) {
  return Boolean(hours) && STOREFRONT_DAYS.some((day) => parseHours(hours?.[day] ?? "") !== null);
}

/**
 * Whether an order can be made "as soon as possible" right now. A store that has posted no
 * readable hours for today is treated as open, as the storefront has always done.
 */
export function pickupOpenNow(hours: Hours | null | undefined, timeZone: string | null | undefined, settings: PickupSettings, now = new Date()) {
  const clock = clockReader(safeZone(timeZone))(now);
  const closed = new Set(settings.closedDates);
  if (closed.has(clock.date)) return openAt(hours ?? {}, closed, clock);
  if (parseHours(hours?.[STOREFRONT_DAYS[clock.day]] ?? "") === null) return true;
  return openAt(hours ?? {}, closed, clock);
}

/**
 * Every pickup time a shopper can choose, earliest first: on the 15-minute grid, at least the lead
 * time from now, with the store open both at that time and one lead time before it (so the order
 * can be put together after the doors open).
 */
export function pickupSlots(hours: Hours | null | undefined, timeZone: string | null | undefined, settings: PickupSettings, now = new Date()): Date[] {
  if (!hours || !hasReadableHours(hours)) return [];
  const zone = safeZone(timeZone);
  const read = clockReader(zone);
  const closed = new Set(settings.closedDates);
  const step = SLOT_MINUTES * 60_000;
  const lead = settings.leadMinutes * 60_000;
  const days = new Set<string>();
  const slots: Date[] = [];
  for (let at = Math.ceil((now.getTime() + lead) / step) * step; at - now.getTime() <= (PICKUP_DAYS + 1) * 86_400_000; at += step) {
    const clock = read(new Date(at));
    days.add(clock.date);
    if (days.size > PICKUP_DAYS) break;
    if (!openAt(hours, closed, clock)) continue;
    if (lead && !openAt(hours, closed, read(new Date(at - lead)))) continue;
    slots.push(new Date(at));
  }
  return slots;
}

/** A shopper who picked the first time and then typed a card number is not turned away for those minutes. */
const GRACE_MINUTES = 10;

export type PickupTimeCheck = { ok: true; scheduledFor: Date | null } | { ok: false; message: string };

/** Server rule for the time sent with an order: empty means as soon as possible, which needs an open store. */
export function checkPickupTime(hours: Hours | null | undefined, timeZone: string | null | undefined, settings: PickupSettings, value: unknown, now = new Date()): PickupTimeCheck {
  if (value == null || value === "") {
    if (pickupOpenNow(hours, timeZone, settings, now)) return { ok: true, scheduledFor: null };
    return pickupSlots(hours, timeZone, settings, now).length
      ? { ok: false, message: "The store is closed right now. Choose a pickup time." }
      : { ok: true, scheduledFor: null };
  }
  const at = new Date(String(value));
  if (typeof value !== "string" || Number.isNaN(at.getTime())) return { ok: false, message: "Choose a valid pickup time." };
  const earlier = new Date(now.getTime() - GRACE_MINUTES * 60_000);
  if (at.getTime() <= now.getTime() || !pickupSlots(hours, timeZone, settings, earlier).some((slot) => slot.getTime() === at.getTime())) {
    return { ok: false, message: "That pickup time is no longer available. Choose another time." };
  }
  return { ok: true, scheduledFor: at };
}

const dayKey = (at: Date, zone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);

/** "Today", "Tomorrow" or "Sat, Dec 5", on the store's calendar. */
export function pickupDayLabel(at: Date | string, timeZone: string | null | undefined, now = new Date()) {
  const zone = safeZone(timeZone);
  const key = dayKey(new Date(at), zone);
  if (key === dayKey(now, zone)) return "Today";
  if (key === dayKey(new Date(now.getTime() + 86_400_000), zone)) return "Tomorrow";
  return new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short", month: "short", day: "numeric" }).format(new Date(at));
}

export function pickupClockLabel(at: Date | string, timeZone: string | null | undefined) {
  return new Intl.DateTimeFormat("en-US", { timeZone: safeZone(timeZone), hour: "numeric", minute: "2-digit" }).format(new Date(at));
}

/** "Today 6:30 PM", "Tomorrow 9:15 AM", "Sat, Dec 5 12:00 PM". */
export function pickupTimeLabel(at: Date | string, timeZone: string | null | undefined, now = new Date()) {
  return `${pickupDayLabel(at, timeZone, now)} ${pickupClockLabel(at, timeZone)}`;
}

/** The same time with its date spelled out, for receipts and emails read on another day: "Sat, Dec 5, 12:00 PM EST". */
export function pickupTimeFull(at: Date | string, timeZone: string | null | undefined) {
  return new Intl.DateTimeFormat("en-US", { timeZone: safeZone(timeZone), weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(new Date(at));
}

/** "Eastern Time", for "Times in Eastern Time": never the raw "America/New_York". */
export function timeZoneName(timeZone: string | null | undefined, now = new Date()) {
  const zone = safeZone(timeZone);
  if (zone === "UTC") return "UTC";
  try {
    const name = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longGeneric" }).formatToParts(now).find((part) => part.type === "timeZoneName")?.value;
    if (name && !/^(GMT|UTC)/.test(name)) return name;
  } catch {
    // Fall through to the city.
  }
  return `${(zone.split("/").pop() || zone).replace(/_/g, " ")} time`;
}

export type PickupGroup = { label: string; slots: Array<{ value: string; label: string; localMinute: number; offsetMinutes: number }> };

/** The slots by day, as the two dropdowns show them. */
export function groupPickupSlots(slots: Date[], timeZone: string | null | undefined, now = new Date()): PickupGroup[] {
  const groups: PickupGroup[] = [];
  const read = clockReader(safeZone(timeZone));
  for (const slot of slots) {
    const label = pickupDayLabel(slot, timeZone, now);
    // Keep the business clock and its UTC offset independent of the displayed label.
    const { date, minutes } = read(slot);
    const offsetMinutes = Date.parse(date + "T00:00:00Z") / 60_000 + minutes - Math.floor(slot.getTime() / 60_000);
    const entry = { value: slot.toISOString(), label: pickupClockLabel(slot, timeZone), localMinute: minutes, offsetMinutes };
    const group = groups.find((item) => item.label === label);
    if (group) group.slots.push(entry);
    else groups.push({ label, slots: [entry] });
  }
  // At a fall-back transition two distinct instants can share a clock label.
  for (const group of groups) {
    const seen = new Set<string>();
    const repeated = new Set<string>();
    for (const slot of group.slots) {
      if (seen.has(slot.label)) repeated.add(slot.label);
      seen.add(slot.label);
    }
    if (!repeated.size) continue;
    const format = new Intl.DateTimeFormat("en-US", { timeZone: safeZone(timeZone), hour: "numeric", minute: "2-digit", timeZoneName: "shortOffset" });
    for (const slot of group.slots) {
      if (repeated.has(slot.label)) slot.label = format.format(new Date(slot.value));
    }
  }
  return groups;
}

/**
 * The weekly hours with this week's closed dates written in as "Closed", so the open-now line,
 * the hours list and the checkout all tell the shopper the same thing on a holiday.
 */
export function hoursWithClosedDates<T extends Hours>(hours: T, timeZone: string | null | undefined, settings: PickupSettings, now = new Date()): T {
  if (!settings.closedDates.length) return hours;
  const read = clockReader(safeZone(timeZone));
  const closed = new Set(settings.closedDates);
  const result = { ...hours };
  for (let offset = 0; offset < PICKUP_DAYS; offset += 1) {
    const clock = read(new Date(now.getTime() + offset * 86_400_000));
    if (closed.has(clock.date)) (result as Hours)[STOREFRONT_DAYS[clock.day]] = "Closed";
  }
  return result;
}

/** Staff see a scheduled order as "due" once its lead time starts; until then it waits out of the way. */
export function pickupDueAt(scheduledFor: Date | string, settings: PickupSettings) {
  return new Date(new Date(scheduledFor).getTime() - Math.max(settings.leadMinutes, SLOT_MINUTES) * 60_000);
}
