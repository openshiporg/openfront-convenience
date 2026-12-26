"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";

import {
  Dot,
  buttonClass,
  dangerButtonClass,
  inputClass,
  panelClass,
  primaryButtonClass,
  type DotTone,
} from "../components/cv-ui";
import { quantityText, shortRef } from "../lib/labels";
import type { PlatformOption } from "../lib/projection";
import {
  fastAddPosLine,
  fastCancelBasket,
  fastCompleteExactCash,
  fastCreatePosCart,
  fastLoadPosCart,
  fastReadPosOperationOutcome,
  fastRecordAgeCheck,
  type FastPosCartSummary,
  type FastPosOperationOutcome,
  type FastPosOperationScope,
  type FastPosResult,
} from "./fast-pos-actions";
import { PlatformSelect } from "../components/PlatformSelect";

function operationKey(label: string): string {
  return `fast-pos-${label}-${crypto.randomUUID()}`;
}

function optionMatchesScan(option: PlatformOption, scan: string): boolean {
  const candidate = scan.trim().toLowerCase();
  if (!candidate) return false;
  return [option.id, option.label, ...(option.detail || "").split("·")].some(
    (value) => value.trim().toLowerCase() === candidate,
  );
}

function optionMatchesBarcode(option: PlatformOption, scan: string): boolean {
  const candidate = scan.trim().toLowerCase();
  if (!candidate) return false;
  // Projection detail starts with SKU; remaining identifiers are actual active
  // barcode values, which must survive local option matching and retries.
  return (option.detail || "")
    .split("·")
    .slice(1)
    .some((value) => value.trim().toLowerCase() === candidate);
}

type PendingPosIntent =
  | {
      scope: "createPosCart";
      idempotencyKey: string;
      registerSessionId: string;
      cashierId: string;
    }
  | {
      scope: "addPosCartLine";
      idempotencyKey: string;
      cartId: string;
      barcode: string | null;
      variantId: string | null;
      quantity: string;
    }
  | {
      scope: "completePosSale";
      idempotencyKey: string;
      cartId: string;
      amountCents: number;
      tenderedCents?: number;
      method?: "cash" | "card";
    };

/** Whole years between the date of birth on an ID (MM/DD/YYYY) and today; null if unreadable. */
function ageFromBirthDate(value: string): number | null {
  const match = /^\s*(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})\s*$/.exec(value);
  if (!match) return null;
  const [month, day, year] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const born = new Date(year, month - 1, day);
  if (born.getFullYear() !== year || born.getMonth() !== month - 1 || born.getDate() !== day) return null;
  const today = new Date();
  if (born > today) return null;
  let age = today.getFullYear() - year;
  if (today.getMonth() < month - 1 || (today.getMonth() === month - 1 && today.getDate() < day)) age -= 1;
  return age >= 0 && age <= 120 ? age : null;
}

function parsePendingIntent(value: string): PendingPosIntent | null {
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    if (
      typeof parsed.idempotencyKey !== "string" ||
      typeof parsed.scope !== "string"
    ) {
      return null;
    }
    if (
      parsed.scope === "createPosCart" &&
      typeof parsed.registerSessionId === "string" &&
      typeof parsed.cashierId === "string"
    ) {
      return parsed as PendingPosIntent;
    }
    if (
      parsed.scope === "addPosCartLine" &&
      typeof parsed.cartId === "string" &&
      (typeof parsed.barcode === "string" || parsed.barcode === null) &&
      (typeof parsed.variantId === "string" || parsed.variantId === null) &&
      typeof parsed.quantity === "string"
    ) {
      return parsed as PendingPosIntent;
    }
    if (
      parsed.scope === "completePosSale" &&
      typeof parsed.cartId === "string" &&
      Number.isSafeInteger(parsed.amountCents) &&
      Number(parsed.amountCents) >= 0 &&
      (parsed.tenderedCents === undefined || Number.isSafeInteger(parsed.tenderedCents)) &&
      (parsed.method === undefined || parsed.method === "cash" || parsed.method === "card")
    ) {
      return parsed as PendingPosIntent;
    }
    return null;
  } catch {
    return null;
  }
}

function outcomeScope(scope: PendingPosIntent["scope"]): FastPosOperationScope {
  return scope;
}

export function FastCheckoutStation({
  businessId,
  storeId,
  carts: initialCarts,
  registerSessions,
  employees: allEmployees,
  selfEmployeeId = "",
  variants,
  currencyCode,
}: {
  currencyCode: string;
  businessId: string;
  storeId: string;
  carts: PlatformOption[];
  registerSessions: PlatformOption[];
  employees: PlatformOption[];
  selfEmployeeId?: string;
  variants: PlatformOption[];
}) {
  // The server accepts only the signed-in employee as cashier, so offer no one else.
  const employees = useMemo(() => {
    const own = allEmployees.filter((option) => option.id === selfEmployeeId);
    return own.length ? own : allEmployees;
  }, [allEmployees, selfEmployeeId]);
  const storageKey = `openfront-fast-pos:${businessId}:${storeId}:cart`;
  const pendingStorageKey = `${storageKey}:pending-operation`;
  const [pendingIntent, setPendingIntent] = useState<PendingPosIntent | null>(
    null,
  );
  const pendingIntentRef = useRef<PendingPosIntent | null>(null);
  const restoredIntentRef = useRef(false);
  const checkPendingOutcomeRef = useRef<() => void>(() => {});
  const [pendingOutcome, setPendingOutcome] =
    useState<FastPosOperationOutcome["state"]>("unknown");
  const [pendingCanRetry, setPendingCanRetry] = useState(false);
  const [carts, setCarts] = useState(initialCarts);
  const [cartId, setCartId] = useState(initialCarts[0]?.id ?? "");
  const [registerSessionId, setRegisterSessionId] = useState(
    registerSessions[0]?.id ?? "",
  );
  const [cashierId, setCashierId] = useState(employees[0]?.id ?? "");
  const [scan, setScan] = useState("");
  const [variantId, setVariantId] = useState(variants[0]?.id ?? "");
  const [quantity, setQuantity] = useState("1");
  const [summary, setSummary] = useState<FastPosCartSummary | null>(null);
  const [message, setMessage] = useState(
    "Ready",
  );
  const [saleId, setSaleId] = useState<string | null>(null);
  const [cashGiven, setCashGiven] = useState("");
  const [changeDue, setChangeDue] = useState<number | null>(null);
  // Card: the cashier takes the amount on the card machine, then confirms it here.
  const [cardStep, setCardStep] = useState(false);
  // ID check for age-restricted items: which basket contents were checked, and how.
  const [birthDate, setBirthDate] = useState("");
  const [ageChecked, setAgeChecked] = useState<{ basket: string; passed: boolean } | null>(null);
  const [ageNoteFor, setAgeNoteFor] = useState<{ cartId: string; text: string } | null>(null);
  const restoredCartRef = useRef(false);
  const [pending, startTransition] = useTransition();
  const scanRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setCarts(initialCarts);
    setCartId((current) =>
      initialCarts.some((cart) => cart.id === current)
        ? current
        : (initialCarts[0]?.id ?? ""),
    );
  }, [initialCarts]);

  useEffect(() => {
    const serialized = window.localStorage.getItem(pendingStorageKey);
    if (!serialized) return;
    const restored = parsePendingIntent(serialized);
    if (restored) {
      pendingIntentRef.current = restored;
      restoredIntentRef.current = true;
      setPendingIntent(restored);
    } else {
      window.localStorage.removeItem(pendingStorageKey);
    }
  }, [pendingStorageKey]);

  useEffect(() => {
    // Bring back the basket this register was on, once. Doing it on every basket
    // change put the screen back on the old basket right after "New basket".
    if (restoredCartRef.current) return;
    restoredCartRef.current = true;
    const retained = window.localStorage.getItem(storageKey);
    if (retained && carts.some((cart) => cart.id === retained)) {
      const frame = requestAnimationFrame(() => setCartId(retained));
      return () => cancelAnimationFrame(frame);
    }
  }, [carts, storageKey]);

  useEffect(() => {
    if (cartId) window.localStorage.setItem(storageKey, cartId);
  }, [cartId, storageKey]);

  useEffect(() => {
    let current = true;
    if (!cartId) {
      return () => {
        current = false;
      };
    }
    startTransition(async () => {
      const result = await loadBasket(cartId);
      if (!current) return;
      setSummary(result.cart);
      setMessage(result.message);
    });
    return () => {
      current = false;
    };
    // loadBasket only reads the scope listed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [businessId, cartId, storeId]);

  const selectedCart = useMemo(
    () => carts.find((cart) => cart.id === cartId) ?? null,
    [cartId, carts],
  );
  const selectedVariantId = variants.some((option) => option.id === variantId)
    ? variantId
    : (variants[0]?.id ?? "");

  // Server calls reject when the connection drops. A rejection left in a transition replaces the
  // whole dashboard with an error page, so every read and check here ends in an answer.
  const loadBasket = (id: string): Promise<FastPosResult> =>
    fastLoadPosCart({ businessId, storeId, cartId: id }).catch(() => ({
      ok: false,
      message: "Basket could not be loaded. Check the connection.",
      cart: null,
    }));

  const focusScanner = () =>
    requestAnimationFrame(() => scanRef.current?.focus());

  const clearPendingIntent = () => {
    pendingIntentRef.current = null;
    setPendingIntent(null);
    setPendingOutcome("unknown");
    setPendingCanRetry(false);
    window.localStorage.removeItem(pendingStorageKey);
  };

  const applyCartSummary = (cart: FastPosCartSummary) => {
    setSummary(cart);
    setCarts((current) => [
      {
        id: cart.id,
        label: shortRef(cart.reference),
        detail: `${cart.lineCount} ${cart.lineCount === 1 ? "line" : "lines"} · ${money(cart.totalCents)}`,
      },
      ...current.filter((item) => item.id !== cart.id),
    ]);
  };

  const settleIntent = async (
    intent: PendingPosIntent,
    result?: FastPosResult,
    outcome?: FastPosOperationOutcome,
  ) => {
    if (!result?.ok && outcome?.state !== "succeeded") {
      if (result && outcome?.state === "not_found") {
        // The server answered with a refusal and holds no result for this key:
        // nothing is in doubt, so show the reason and free the register.
        clearPendingIntent();
        setMessage(result.message || "Not committed");
        focusScanner();
        return;
      }
      setPendingOutcome(outcome?.state ?? "unknown");
      setPendingCanRetry(Boolean(outcome?.retryable));
      setMessage(
        outcome?.state === "not_found"
          ? "Not committed"
          : outcome?.state === "processing"
            ? "Still processing"
            : result?.message ||
              "Outcome unknown",
      );
      return;
    }

    const committed = outcome?.state === "succeeded";
    if (intent.scope === "createPosCart") {
      const cart =
        result?.cart ??
        (committed && outcome?.id
          ? (await loadBasket(outcome.id)).cart
          : null);
      // The last sale's change and receipt stay on screen until the next item is scanned.
      if (cart) {
        applyCartSummary(cart);
        setCartId(cart.id);
      } else if (outcome?.id) {
        // Started, but not readable yet: stay on it so it can be refreshed.
        setCartId(outcome.id);
      }
      setMessage(
        result?.message ||
          (cart
            ? `${cart.reference} open`
            : "Basket started"),
      );
    } else if (intent.scope === "addPosCartLine") {
      const cart =
        result?.cart ??
        (committed
          ? (await loadBasket(intent.cartId)).cart
          : null);
      if (cart) applyCartSummary(cart);
      // The basket changed and its new total is unknown: never leave the old one payable.
      else setSummary(null);
      setSaleId(null);
      setChangeDue(null);
      setScan("");
      setMessage(result?.message || "Item added");
    } else {
      const completedSaleId = result?.saleId || outcome?.id || null;
      setSaleId(completedSaleId);
      setChangeDue(intent.tenderedCents != null ? intent.tenderedCents - intent.amountCents : null);
      setSummary(null);
      setCarts((current) =>
        current.filter((cart) => cart.id !== intent.cartId),
      );
      // The next customer starts on an empty basket, not on one that was parked.
      setCartId("");
      window.localStorage.removeItem(storageKey);
      setMessage(
        result?.message ||
          `Sale completed · ${shortRef(outcome?.reference) || "receipt ready"}`,
      );
    }
    clearPendingIntent();
    if (intent.scope === "completePosSale" && registerSessionId && cashierId) {
      beginIntent({
        scope: "createPosCart",
        registerSessionId,
        cashierId,
        idempotencyKey: operationKey("cart"),
      });
    }
    focusScanner();
  };

  const readIntentOutcome = async (intent: PendingPosIntent) =>
    fastReadPosOperationOutcome({
      businessId,
      storeId,
      scope: outcomeScope(intent.scope),
      idempotencyKey: intent.idempotencyKey,
    }).catch((): FastPosOperationOutcome => ({
      state: "unknown",
      retryable: false,
      id: null,
      status: null,
      reference: null,
    }));

  const runIntent = (intent: PendingPosIntent) => {
    startTransition(async () => {
      let result: FastPosResult | undefined;
      try {
        if (intent.scope === "createPosCart") {
          result = await fastCreatePosCart({
            businessId,
            storeId,
            registerSessionId: intent.registerSessionId,
            cashierId: intent.cashierId,
            idempotencyKey: intent.idempotencyKey,
          });
        } else if (intent.scope === "addPosCartLine") {
          result = await fastAddPosLine({
            businessId,
            storeId,
            cartId: intent.cartId,
            barcode: intent.barcode,
            variantId: intent.variantId,
            quantity: intent.quantity,
            idempotencyKey: intent.idempotencyKey,
          });
        } else {
          result = await fastCompleteExactCash({
            businessId,
            storeId,
            cartId: intent.cartId,
            amountCents: intent.amountCents,
            tenderedCents: intent.tenderedCents,
            method: intent.method,
            idempotencyKey: intent.idempotencyKey,
          });
        }
      } catch {
        // The request may have committed before the response was lost; resolve
        // by its durable key instead of creating a new operation.
      }
      if (result?.ok) {
        await settleIntent(intent, result);
        return;
      }
      if (result) setMessage(result.message);
      const outcome = await readIntentOutcome(intent);
      await settleIntent(intent, result, outcome);
    });
  };

  const beginIntent = (intent: PendingPosIntent) => {
    if (pendingIntentRef.current) return;
    pendingIntentRef.current = intent;
    setPendingIntent(intent);
    setPendingOutcome("unknown");
    setPendingCanRetry(false);
    window.localStorage.setItem(pendingStorageKey, JSON.stringify(intent));
    runIntent(intent);
  };

  const checkPendingOutcome = () => {
    const intent = pendingIntentRef.current;
    if (!intent) return;
    startTransition(async () => {
      const outcome = await readIntentOutcome(intent);
      await settleIntent(intent, undefined, outcome);
    });
  };
  checkPendingOutcomeRef.current = checkPendingOutcome;

  const retryPendingIntent = () => {
    const intent = pendingIntentRef.current;
    if (
      intent &&
      pendingCanRetry &&
      (pendingOutcome === "not_found" || pendingOutcome === "processing")
    ) {
      runIntent(intent);
    }
  };

  const discardUncommittedIntent = () => {
    if (pendingOutcome !== "not_found") return;
    if (
      window.confirm(
        "The server reports no committed result for this operation. Discard it and allow a new POS action?",
      )
    ) {
      clearPendingIntent();
      setMessage("Discarded");
    }
  };

  const startBasket = () => {
    // An empty basket is already a new basket; making another only leaves strays.
    if (cartId && summary?.id === cartId && summary.lineCount === 0) {
      setMessage("This basket is empty. Scan an item.");
      focusScanner();
      return;
    }
    beginIntent({
      scope: "createPosCart",
      registerSessionId,
      cashierId,
      idempotencyKey: operationKey("cart"),
    });
  };

  const addItem = () => {
    if (!cartId) return;
    const scanValue = scan.trim();
    const matchedVariant = variants.find((option) =>
      optionMatchesScan(option, scanValue),
    );
    const matchedBarcode = variants.some((option) =>
      optionMatchesBarcode(option, scanValue),
    );
    beginIntent({
      scope: "addPosCartLine",
      cartId,
      barcode:
        scanValue && (!matchedVariant || matchedBarcode) ? scanValue : null,
      variantId: matchedVariant?.id || (!scanValue ? selectedVariantId : null),
      quantity,
      idempotencyKey: operationKey("line"),
    });
  };

  const refreshSelectedCart = () => {
    if (!cartId) return;
    startTransition(async () => {
      const result = await loadBasket(cartId);
      setSummary(result.cart);
      if (result.cart) applyCartSummary(result.cart);
      setMessage(result.message);
    });
  };

  // Cash handed over, in dollars. Empty means the customer paid the exact total.
  const cashGivenCents = /^\d{1,6}(\.\d{0,2})?$/.test(cashGiven.trim()) ? Math.round(Number(cashGiven) * 100) : null;
  const cashTotal = summary?.totalCents ?? 0;
  const cashShort = cashGiven.trim() !== "" && (cashGivenCents === null || cashGivenCents < cashTotal);
  const completeExactCash = () => {
    if (!cartId || !summary || summary.id !== cartId || !summary.linesLoaded)
      return;
    if (cashShort) return;
    beginIntent({
      scope: "completePosSale",
      cartId,
      amountCents: summary.totalCents,
      ...(cashGivenCents !== null && cashGivenCents > summary.totalCents ? { tenderedCents: cashGivenCents } : {}),
      idempotencyKey: operationKey("exact-cash"),
    });
    setCashGiven("");
  };

  const completeCard = () => {
    if (!cartId || !summary || summary.id !== cartId || !summary.linesLoaded) return;
    setCardStep(false);
    beginIntent({
      scope: "completePosSale",
      cartId,
      amountCents: summary.totalCents,
      method: "card",
      idempotencyKey: operationKey("card"),
    });
    setCashGiven("");
  };

  // The check covers the basket as it stood; a changed basket needs a new look.
  const basketSignature = summary ? `${summary.id}:${summary.lineCount}:${summary.totalCents}` : "";
  const minimumAge = summary?.minimumAge ?? null;
  const idChecked = ageChecked?.basket === basketSignature ? ageChecked : null;
  const idNeeded = minimumAge !== null && summary?.id === cartId && summary.lineCount > 0 && !idChecked?.passed;
  const birthAge = ageFromBirthDate(birthDate);
  const recordIdCheck = () => {
    if (!cartId || birthAge === null || !basketSignature) return;
    const signature = basketSignature;
    startTransition(async () => {
      const result = await fastRecordAgeCheck({
        businessId,
        storeId,
        cartId,
        employeeId: cashierId,
        age: birthAge,
        idempotencyKey: operationKey("id-check"),
      }).catch(() => ({ ok: false, passed: false, message: "ID check was not confirmed. Try again." }));
      setAgeNoteFor({ cartId, text: result.message });
      if (result.ok) {
        setAgeChecked({ basket: signature, passed: result.passed });
        setBirthDate("");
      }
    });
  };
  const ageNote = ageNoteFor?.cartId === cartId ? ageNoteFor.text : "";
  const idRefused = Boolean(idChecked && !idChecked.passed);
  const cancelRefusedBasket = () => {
    if (!cartId || !idRefused) return;
    const cancelled = cartId;
    startTransition(async () => {
      const result = await fastCancelBasket({
        businessId,
        storeId,
        cartId: cancelled,
        reason: `ID check: under ${minimumAge}`,
        idempotencyKey: operationKey("cancel"),
      }).catch(() => ({ ok: false, message: "Cancel was not confirmed. Try again." }));
      // An earlier try may have cancelled it without its answer arriving.
      const cancelledBefore = !result.ok && (await loadBasket(cancelled)).cart?.status === "voided";
      setMessage(cancelledBefore ? "Basket cancelled" : result.message);
      if (!result.ok && !cancelledBefore) return;
      setCarts((current) => current.filter((cart) => cart.id !== cancelled));
      setSummary(null);
      setCartId("");
      window.localStorage.removeItem(storageKey);
      if (registerSessionId && cashierId) {
        beginIntent({ scope: "createPosCart", registerSessionId, cashierId, idempotencyKey: operationKey("cart") });
      }
    });
  };

  useEffect(() => {
    if (!pendingIntent?.idempotencyKey || !restoredIntentRef.current) return;
    restoredIntentRef.current = false;
    checkPendingOutcomeRef.current();
  }, [pendingIntent?.idempotencyKey]);

  const field = "grid min-w-0 gap-1.5 text-xs font-medium text-muted-foreground";
  const compact = `${inputClass} h-9 max-sm:h-11`;
  const money = (cents: number) => {
    try {
      return new Intl.NumberFormat("en-US", { style: "currency", currency: currencyCode }).format(cents / 100);
    } catch {
      return (cents / 100).toFixed(2);
    }
  };
  const lineCount = summary?.lineCount ?? 0;
  const basketUnread = Boolean(cartId) && (summary?.id === cartId ? !summary.linesLoaded : !pending);
  const basketState: { tone: DotTone; label: string } = pendingIntent
    ? { tone: "warn", label: "Awaiting confirmation" }
    : cartId
      ? { tone: "ok", label: shortRef(summary?.reference) || selectedCart?.label || "Basket open" }
      : { tone: "muted", label: "No basket" };

  return (
    <section
      className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]"
      aria-labelledby="fast-checkout-heading"
    >
      <div className={`${panelClass} min-w-0 space-y-4`}>
        <form
          className={`grid min-w-0 gap-3 sm:items-end ${
            variants.length
              ? "sm:grid-cols-[minmax(0,1fr)_10rem_6rem_auto]"
              : "sm:grid-cols-[minmax(0,1fr)_6rem_auto]"
          }`}
          onSubmit={(event) => {
            event.preventDefault();
            addItem();
          }}
        >
          <label className={field}>
            Barcode or PLU
            <input
              ref={scanRef}
              value={scan}
              disabled={Boolean(pendingIntent)}
              onChange={(event) => setScan(event.target.value)}
              autoFocus
              autoComplete="off"
              inputMode="numeric"
              placeholder="Scan, then Enter"
              className={`${inputClass} h-12 font-mono text-base max-sm:h-12`}
            />
          </label>
          {variants.length > 0 ? (
            <label className={field}>
              Item
              <PlatformSelect
                value={selectedVariantId}
                disabled={Boolean(pendingIntent)}
                onValueChange={setVariantId}
                options={variants.map((option) => ({ value: option.id, label: option.label }))}
                className="h-12 rounded-[4px] text-[13px] max-sm:text-base"
              />
            </label>
          ) : null}
          <label className={field}>
            Qty
            <input
              value={quantity}
              disabled={Boolean(pendingIntent)}
              onChange={(event) => setQuantity(event.target.value)}
              inputMode="decimal"
              className={`${inputClass} h-12 text-center font-mono tabular-nums max-sm:h-12`}
            />
          </label>
          <button
            type="submit"
            disabled={pending || Boolean(pendingIntent) || !cartId || (!scan.trim() && !selectedVariantId)}
            className={`${primaryButtonClass} h-12 min-h-12 px-6`}
          >
            Add
          </button>
        </form>

        {pendingIntent ? (
          <div className="space-y-3 rounded-md border border-amber-500/40 bg-amber-500/5 p-4" role="status">
            <p className="flex items-baseline gap-2 text-sm font-medium">
              <Dot tone="warn" />
              Action awaiting confirmation
            </p>
            <p className="text-sm text-muted-foreground">{message}</p>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={checkPendingOutcome} disabled={pending} className={buttonClass}>
                Check result
              </button>
              {pendingCanRetry ? (
                <button type="button" onClick={retryPendingIntent} disabled={pending} className={primaryButtonClass}>
                  Retry same operation
                </button>
              ) : null}
              {pendingOutcome === "not_found" ? (
                <button type="button" onClick={discardUncommittedIntent} disabled={pending} className={dangerButtonClass}>
                  Discard uncommitted action
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        <div className="min-w-0 space-y-2 border-t pt-3">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h2 id="fast-checkout-heading" className="text-[14px] font-semibold">
              Register
            </h2>
            <span className="inline-flex items-baseline gap-1.5 text-[13px] text-muted-foreground">
              <Dot tone={basketState.tone} />
              {basketState.label}
            </span>
          </div>
          <div className="grid min-w-0 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
            <label className={field}>
              Basket
              <PlatformSelect
                value={cartId}
                disabled={Boolean(pendingIntent)}
                onValueChange={(next) => {
                  if (next === cartId) return;
                  setCartId(next);
                  setSummary(null);
                  setCardStep(false);
                  setSaleId(null);
                  focusScanner();
                }}
                placeholder="Choose a basket"
                options={carts.map((cart) => ({ value: cart.id, label: cart.detail ? `${cart.label} · ${cart.detail}` : cart.label }))}
                className={"h-9 rounded-[4px] text-[13px] max-sm:h-11 max-sm:text-base"}
              />
            </label>
            <label className={field}>
              Till
              <PlatformSelect
                value={registerSessionId}
                disabled={Boolean(pendingIntent)}
                onValueChange={setRegisterSessionId}
                placeholder="No open till"
                options={registerSessions.map((option) => ({ value: option.id, label: option.label }))}
                className="h-9 rounded-[4px] text-[13px] max-sm:h-11 max-sm:text-base"
              />
            </label>
            <label className={field}>
              Cashier
              <PlatformSelect
                value={cashierId}
                disabled={Boolean(pendingIntent)}
                onValueChange={setCashierId}
                placeholder="No cashier"
                options={employees.map((option) => ({ value: option.id, label: option.label }))}
                className="h-9 rounded-[4px] text-[13px] max-sm:h-11 max-sm:text-base"
              />
            </label>
            <button
              type="button"
              onClick={startBasket}
              disabled={pending || Boolean(pendingIntent) || !registerSessionId || !cashierId}
              className={buttonClass}
            >
              New basket
            </button>
          </div>
        </div>
      </div>

      <aside
        aria-label="Current basket"
        className="flex min-w-0 flex-col rounded-md border bg-background"
      >
        <div className="min-w-0 px-4 pb-4 pt-3">
          <div className="flex items-baseline justify-between gap-3 border-b border-dashed pb-2 text-[12px] text-muted-foreground">
            <span className="break-all font-mono">{shortRef(summary?.reference) || selectedCart?.label || "No basket"}</span>
            <span className="tabular-nums">
              {lineCount} {lineCount === 1 ? "line" : "lines"}
            </span>
          </div>
          <div className="max-h-72 overflow-y-auto">
            {summary?.lines.map((line) => (
              <div key={line.id} className="flex items-start justify-between gap-3 border-b border-dashed py-2 text-xs">
                <div className="min-w-0 font-sans">
                  <p className="break-words font-medium">{line.title}</p>
                  <p className="font-mono text-[12px] tabular-nums text-muted-foreground">
                    {quantityText(line.quantity)}{line.unitOfMeasure && line.unitOfMeasure !== "each" ? ` ${line.unitOfMeasure}` : ""} × {money(line.unitPriceCents)}
                    {line.discountCents ? ` · −${money(line.discountCents)}` : ""}
                    {line.taxCents ? ` · tax ${money(line.taxCents)}` : ""}
                  </p>
                </div>
                <span className="shrink-0 font-mono tabular-nums">{money(line.totalCents)}</span>
              </div>
            ))}
            {summary?.lineCount === 0 ? (
              <p className="py-3 font-sans text-xs text-muted-foreground">No items</p>
            ) : null}
            {basketUnread ? (
              <div className="space-y-2 py-3 font-sans">
                <p className="flex items-baseline gap-2 text-xs text-amber-700 dark:text-amber-300">
                  <Dot tone="warn" />
                  Item list unavailable. Payment is off.
                </p>
                <button type="button" onClick={refreshSelectedCart} disabled={pending} className={buttonClass}>
                  Refresh items
                </button>
              </div>
            ) : null}
          </div>
          <div className="mt-3 flex items-baseline justify-between gap-3 border-t border-foreground/70 pt-2">
            <span className="text-[12px] font-medium text-muted-foreground">Total</span>
            <span className="font-mono text-4xl font-medium tabular-nums tracking-tight">{money(summary?.totalCents ?? 0)}</span>
          </div>
        </div>
        <div className="space-y-3 border-t px-4 py-3">
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-3">
            <label className={field}>
              Cash given
              <input
                value={cashGiven}
                onChange={(event) => setCashGiven(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); completeExactCash(); } }}
                inputMode="decimal"
                autoComplete="off"
                placeholder={money(cashTotal)}
                aria-invalid={cashShort || undefined}
                aria-describedby="fast-pos-change"
                className={`${inputClass} h-11 text-base tabular-nums`}
              />
            </label>
            <p id="fast-pos-change" className="pb-2 text-right text-xs text-muted-foreground" aria-live="polite">
              {cashShort ? "Less than the total" : <>Change <span className="block font-mono text-lg font-medium tabular-nums text-foreground">{money(Math.max(0, (cashGivenCents ?? cashTotal) - cashTotal))}</span></>}
            </p>
          </div>
          {idNeeded ? (
            <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/5 p-3">
              <p className="flex items-baseline gap-2 text-sm font-medium">
                <Dot tone="warn" />
                Check ID · must be {minimumAge}+
              </p>
              <div className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2">
                <label className={field}>
                  Date of birth on the ID
                  <input
                    value={birthDate}
                    onChange={(event) => setBirthDate(event.target.value)}
                    onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); recordIdCheck(); } }}
                    inputMode="numeric"
                    autoComplete="off"
                    placeholder="MM/DD/YYYY"
                    className={`${inputClass} h-11 text-base tabular-nums`}
                  />
                </label>
                <button
                  type="button"
                  onClick={recordIdCheck}
                  disabled={pending || Boolean(pendingIntent) || birthAge === null || !cashierId}
                  className={`${buttonClass} h-11`}
                >
                  ID checked
                </button>
              </div>
              {ageNote ? (
                <p className="text-xs text-muted-foreground" role="status">
                  {ageNote}
                </p>
              ) : null}
              {idRefused ? (
                <button type="button" onClick={cancelRefusedBasket} disabled={pending || Boolean(pendingIntent)} className={`${buttonClass} h-11 w-full`}>
                  Cancel this basket
                </button>
              ) : null}
            </div>
          ) : null}
          {cardStep ? (
            <div className="space-y-2 rounded-md border p-3" role="group" aria-label="Card payment">
              <p className="text-sm">
                Take <span className="font-mono font-medium tabular-nums">{money(cashTotal)}</span> on the card machine.
              </p>
              <div className="grid grid-cols-2 gap-2">
                <button type="button" onClick={() => setCardStep(false)} disabled={pending} className={`${buttonClass} h-11`}>
                  Back
                </button>
                <button
                  type="button"
                  onClick={completeCard}
                  disabled={pending || Boolean(pendingIntent) || idNeeded}
                  className={`${primaryButtonClass} h-11`}
                >
                  Card approved
                </button>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
              <button
                type="button"
                onClick={completeExactCash}
                disabled={
                  idNeeded ||
                  cashShort ||
                  pending ||
                  Boolean(pendingIntent) ||
                  !cartId ||
                  summary?.id !== cartId ||
                  !summary.linesLoaded ||
                  summary.lineCount < 1
                }
                className={`${primaryButtonClass} h-12 w-full`}
              >
                {cashGivenCents !== null && cashGivenCents > cashTotal ? "Take cash" : "Exact cash"}
              </button>
              <button
                type="button"
                onClick={() => setCardStep(true)}
                disabled={
                  idNeeded ||
                  pending ||
                  Boolean(pendingIntent) ||
                  !cartId ||
                  summary?.id !== cartId ||
                  !summary.linesLoaded ||
                  summary.lineCount < 1 ||
                  cashTotal < 1
                }
                className={`${buttonClass} h-12 px-6`}
              >
                Card
              </button>
            </div>
          )}
          {saleId && changeDue ? (
            <p className="flex items-baseline justify-between gap-3 border-y border-foreground/70 py-2" role="status">
              <span className="text-sm font-medium">Change due</span>
              <span className="font-mono text-3xl font-medium tabular-nums">{money(changeDue)}</span>
            </p>
          ) : null}
          {saleId ? (
            <a
              href={`/dashboard/platform/pos/receipt/${encodeURIComponent(saleId)}?businessId=${encodeURIComponent(businessId)}&storeId=${encodeURIComponent(storeId)}`}
              className={`${buttonClass} w-full`}
            >
              Open receipt
            </a>
          ) : null}
          <p className="text-center text-xs text-muted-foreground" role="status">
            {pending ? "Posting…" : message}
          </p>
        </div>
      </aside>
    </section>
  );
}
