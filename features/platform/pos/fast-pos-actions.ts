"use server";

import { keystoneClient } from "@/features/dashboard/lib/keystoneClient";
import { shortRef } from "../lib/labels";

export type FastPosCartLineSummary = {
  id: string;
  title: string;
  quantity: string;
  unitOfMeasure: string;
  unitPriceCents: number;
  discountCents: number;
  taxCents: number;
  totalCents: number;
};

export type FastPosCartSummary = {
  id: string;
  reference: string;
  status: string;
  totalCents: number;
  lineCount: number;
  lines: FastPosCartLineSummary[];
  linesLoaded: boolean;
  /** Highest minimum age among the age-restricted items in the basket; null when none. */
  minimumAge: number | null;
};

export type FastPosResult = {
  ok: boolean;
  message: string;
  cart: FastPosCartSummary | null;
  saleId?: string | null;
};

export type FastPosOperationScope =
  "createPosCart" | "addPosCartLine" | "completePosSale";

export type FastPosOperationOutcome = {
  state: "not_found" | "processing" | "succeeded" | "unknown";
  retryable: boolean;
  id: string | null;
  status: string | null;
  reference: string | null;
};

type FastPosScope = {
  businessId: string;
  storeId: string;
  idempotencyKey: string;
};

function validScope(input: FastPosScope): boolean {
  return Boolean(
    input.businessId &&
    input.storeId &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/.test(input.idempotencyKey),
  );
}

async function loadCart(
  scope: Pick<FastPosScope, "businessId" | "storeId">,
  cartId: string,
  includeLines = true,
): Promise<FastPosCartSummary | null> {
  const response = await keystoneClient<{
    cart: {
      id: string;
      cartNumber: string | null;
      status: string | null;
      totalCents: number | null;
      linesCount: number;
      business: { id: string } | null;
      store: { id: string } | null;
      restricted: Array<{ variant: { product: { minimumAge: number | null } | null } | null }>;
    } | null;
  }>(
    `
      query FastPosCart($id: ID!) {
        cart(where: { id: $id }) {
          id cartNumber status totalCents linesCount
          business { id }
          store { id }
          restricted: lines(where: { variant: { product: { regulatedSaleType: { not: { equals: none } } } } }, take: 250) {
            variant { product { minimumAge } }
          }
        }
      }
    `,
    { id: cartId },
  );
  const cart = response.success ? response.data.cart : null;
  if (
    !cart ||
    cart.business?.id !== scope.businessId ||
    cart.store?.id !== scope.storeId
  ) {
    return null;
  }
  const lines: FastPosCartLineSummary[] = [];
  let linesLoaded = includeLines && cart.linesCount <= 250;
  if (includeLines && linesLoaded) {
    for (let skip = 0; skip < cart.linesCount; skip += 100) {
      const page = await keystoneClient<{
        cart: {
          lines: Array<{
            id: string;
            title: string | null;
            quantity: string | null;
            unitOfMeasure: string | null;
            unitPriceCents: number | null;
            discountCents: number | null;
            taxCents: number | null;
            totalCents: number | null;
          }>;
        } | null;
      }>(
        `
          query FastPosCartLines($id: ID!, $skip: Int!) {
            cart(where: { id: $id }) {
              lines(take: 100, skip: $skip, orderBy: [{ createdAt: asc }, { id: asc }]) {
                id title: titleSnapshot quantity unitOfMeasure
                unitPriceCents discountCents taxCents totalCents
              }
            }
          }
        `,
        { id: cartId, skip },
      );
      if (!page.success || !page.data.cart) {
        linesLoaded = false;
        break;
      }
      lines.push(
        ...page.data.cart.lines.map((line) => ({
          id: line.id,
          title: line.title || "Item",
          quantity: line.quantity || "?",
          unitOfMeasure: line.unitOfMeasure || "unit",
          unitPriceCents: line.unitPriceCents ?? 0,
          discountCents: line.discountCents ?? 0,
          taxCents: line.taxCents ?? 0,
          totalCents: line.totalCents ?? 0,
        })),
      );
      if (page.data.cart.lines.length === 0 && lines.length < cart.linesCount) {
        linesLoaded = false;
        break;
      }
    }
    if (lines.length !== cart.linesCount) linesLoaded = false;
  }
  return {
    id: cart.id,
    reference: cart.cartNumber || cart.id,
    status: cart.status || "unknown",
    totalCents: cart.totalCents ?? 0,
    lineCount: cart.linesCount,
    lines,
    linesLoaded,
    minimumAge: cart.restricted.length
      ? Math.max(0, ...cart.restricted.map((line) => line.variant?.product?.minimumAge ?? 0))
      : null,
  };
}

export async function fastReadPosOperationOutcome(input: {
  businessId: string;
  storeId: string;
  scope: FastPosOperationScope;
  idempotencyKey: string;
}): Promise<FastPosOperationOutcome> {
  if (!validScope(input)) {
    return {
      state: "unknown",
      retryable: false,
      id: null,
      status: null,
      reference: null,
    };
  }
  const response = await keystoneClient<{
    posOperationOutcome: FastPosOperationOutcome;
  }>(
    `
      query FastPosOperationOutcome($input: PosOperationOutcomeInput!) {
        posOperationOutcome(input: $input) {
          state retryable id status reference
        }
      }
    `,
    { input },
  );
  if (!response.success) {
    return {
      state: "unknown",
      retryable: false,
      id: null,
      status: null,
      reference: null,
    };
  }
  return response.data.posOperationOutcome;
}

export async function fastLoadPosCart(input: {
  businessId: string;
  storeId: string;
  cartId: string;
}): Promise<FastPosResult> {
  if (!input.businessId || !input.storeId || !input.cartId) {
    return { ok: false, message: "Select an open basket.", cart: null };
  }
  const cart = await loadCart(input, input.cartId);
  return {
    ok: Boolean(cart),
    message: cart
      ? `${cart.lineCount} line${cart.lineCount === 1 ? "" : "s"}`
      : "Basket was not found.",
    cart,
  };
}

export async function fastCreatePosCart(input: {
  businessId: string;
  storeId: string;
  registerSessionId: string;
  cashierId: string;
  idempotencyKey: string;
}): Promise<FastPosResult> {
  if (!validScope(input) || !input.registerSessionId || !input.cashierId) {
    return {
      ok: false,
      message: "Choose an open till and cashier.",
      cart: null,
    };
  }
  const response = await keystoneClient<{
    createPosCart: { id: string; reference?: string | null };
  }>(
    `
      mutation FastCreatePosCart($input: CreatePosCartInput!) {
        createPosCart(input: $input) { id reference }
      }
    `,
    { input },
  );
  if (!response.success) {
    return {
      ok: false,
      message: response.error || "Basket could not be started.",
      cart: null,
    };
  }
  const cart = await loadCart(input, response.data.createPosCart.id);
  return {
    ok: Boolean(cart),
    message: cart
      ? `${cart.reference} is ready to scan.`
      : "Basket was not found.",
    cart,
  };
}

export async function fastAddPosLine(input: {
  businessId: string;
  storeId: string;
  cartId: string;
  barcode?: string | null;
  variantId?: string | null;
  quantity: string;
  idempotencyKey: string;
}): Promise<FastPosResult> {
  if (
    !validScope(input) ||
    !input.cartId ||
    (!input.barcode?.trim() && !input.variantId?.trim())
  ) {
    return {
      ok: false,
      message: "Select a basket and scan a barcode or choose an item.",
      cart: null,
    };
  }
  const response = await keystoneClient<{
    addPosCartLine: { id: string };
  }>(
    `
      mutation FastAddPosLine($input: AddPosCartLineInput!) {
        addPosCartLine(input: $input) { id }
      }
    `,
    {
      input: {
        ...input,
        barcode: input.barcode?.trim() || null,
        variantId: input.variantId?.trim() || null,
      },
    },
  );
  const cart = await loadCart(input, input.cartId);
  if (!response.success) {
    return {
      ok: false,
      message: response.error || "Item could not be added.",
      cart,
    };
  }
  return {
    ok: Boolean(cart),
    message: cart
      ? `${cart.lineCount} line${cart.lineCount === 1 ? "" : "s"}`
      : "Item added; basket refresh required.",
    cart,
  };
}

export async function fastCompleteExactCash(input: {
  businessId: string;
  storeId: string;
  cartId: string;
  amountCents: number;
  /** Cash handed over; the drawer gives the difference back as change. */
  tenderedCents?: number;
  /** "card": approved on the store's own card machine. Default is cash. */
  method?: "cash" | "card";
  idempotencyKey: string;
}): Promise<FastPosResult> {
  const card = input.method === "card";
  const tenderedCents = card ? input.amountCents : (input.tenderedCents ?? input.amountCents);
  if (!Number.isSafeInteger(tenderedCents) || tenderedCents < input.amountCents) {
    return { ok: false, message: "Cash given is less than the total.", cart: null };
  }
  if (
    !validScope(input) ||
    !input.cartId ||
    !Number.isSafeInteger(input.amountCents) ||
    input.amountCents < 0
  ) {
    return { ok: false, message: "Select an open basket.", cart: null };
  }
  const cart = await loadCart(input, input.cartId, false);
  if (!cart || cart.status !== "open" || cart.lineCount < 1) {
    return {
      ok: false,
      message: "An open basket with at least one line is required.",
      cart,
    };
  }
  if (cart.totalCents !== input.amountCents) {
    return {
      ok: false,
      message:
        "Basket total changed. Check the basket before taking payment.",
      cart,
    };
  }
  const response = await keystoneClient<{
    completePosSale: {
      id: string;
      status: string;
      reference?: string | null;
    };
  }>(
    `
      mutation FastCompleteExactCash($input: CompletePosSaleInput!) {
        completePosSale(input: $input) { id status reference }
      }
    `,
    {
      input: {
        businessId: input.businessId,
        storeId: input.storeId,
        cartId: input.cartId,
        idempotencyKey: input.idempotencyKey,
        tenders: [
          card
            ? { method: "credit_card", amountCents: input.amountCents }
            : {
                method: "cash",
                amountCents: input.amountCents,
                tenderedCents,
              },
        ],
      },
    },
  );
  if (!response.success) {
    return {
      ok: false,
      message: response.error || "Sale could not be completed.",
      cart,
    };
  }
  return {
    ok: true,
    message: `Sale completed · ${shortRef(response.data.completePosSale.reference) || "receipt ready"}${
      tenderedCents > input.amountCents ? ` · Change due $${((tenderedCents - input.amountCents) / 100).toFixed(2)}` : ""
    }`,
    cart: null,
    saleId: response.data.completePosSale.id,
  };
}


/**
 * The cashier looked at the customer's ID. Records one age check per age rule that
 * covers a restricted item in the basket; the sale itself still re-checks them.
 */
export async function fastRecordAgeCheck(input: {
  businessId: string;
  storeId: string;
  cartId: string;
  employeeId: string;
  /** Age in whole years, worked out from the date of birth on the ID. */
  age: number;
  idempotencyKey: string;
}): Promise<{ ok: boolean; passed: boolean; message: string }> {
  if (!validScope(input) || !input.cartId || !input.employeeId || !Number.isSafeInteger(input.age) || input.age < 0 || input.age > 120) {
    return { ok: false, passed: false, message: "Enter the date of birth on the ID." };
  }
  const loaded = await keystoneClient<{
    cart: {
      business: { id: string } | null;
      store: { id: string } | null;
      lines: Array<{ variant: { product: { id: string; minimumAge: number | null; categories: Array<{ id: string }> } | null } | null }>;
    } | null;
    compliancePolicies: Array<{
      id: string;
      minimumAge: number | null;
      startsAt: string | null;
      endsAt: string | null;
      stores: Array<{ id: string }>;
      products: Array<{ id: string }>;
      categories: Array<{ id: string }>;
    }>;
  }>(
    `
      query FastPosAgeRules($id: ID!, $businessId: ID!) {
        cart(where: { id: $id }) {
          business { id }
          store { id }
          lines(where: { variant: { product: { regulatedSaleType: { not: { equals: none } } } } }, take: 250) {
            variant { product { id minimumAge categories { id } } }
          }
        }
        compliancePolicies(
          where: { business: { id: { equals: $businessId } }, policyType: { equals: age_restriction }, status: { equals: active } }
          take: 500
        ) {
          id minimumAge startsAt endsAt
          stores { id }
          products { id }
          categories { id }
        }
      }
    `,
    { id: input.cartId, businessId: input.businessId },
  );
  const cart = loaded.success ? loaded.data.cart : null;
  if (!loaded.success || !cart || cart.business?.id !== input.businessId || cart.store?.id !== input.storeId) {
    return { ok: false, passed: false, message: "Basket was not found." };
  }
  const now = Date.now();
  const rules = loaded.data.compliancePolicies.filter(
    (policy) =>
      (policy.minimumAge ?? 0) > 0 &&
      (!policy.startsAt || Date.parse(policy.startsAt) <= now) &&
      (!policy.endsAt || Date.parse(policy.endsAt) > now) &&
      (!policy.stores.length || policy.stores.some((store) => store.id === input.storeId)),
  );
  const needed = new Map<string, number>();
  let requiredAge = 0;
  for (const line of cart.lines) {
    const product = line.variant?.product;
    if (!product) continue;
    requiredAge = Math.max(requiredAge, product.minimumAge ?? 0);
    const categoryIds = new Set(product.categories.map((category) => category.id));
    for (const policy of rules) {
      const scoped = policy.products.length > 0 || policy.categories.length > 0;
      if (
        scoped &&
        !policy.products.some((candidate) => candidate.id === product.id) &&
        !policy.categories.some((candidate) => categoryIds.has(candidate.id))
      ) continue;
      needed.set(policy.id, Math.max(needed.get(policy.id) ?? 0, policy.minimumAge ?? 0));
      requiredAge = Math.max(requiredAge, policy.minimumAge ?? 0);
    }
  }
  if (!cart.lines.length) return { ok: true, passed: true, message: "No ID needed for this basket." };
  if (!needed.size) {
    return { ok: false, passed: false, message: "No age rule covers this item. Add one under Restricted sales." };
  }
  const passed = input.age >= requiredAge;
  for (const policyId of needed.keys()) {
    const response = await keystoneClient(
      `
        mutation FastPosAgeCheck($input: VerifyRestrictedSaleAgeInput!) {
          verifyRestrictedSaleAge(input: $input) { id status }
        }
      `,
      {
        input: {
          businessId: input.businessId,
          storeId: input.storeId,
          policyId,
          cartId: input.cartId,
          employeeId: input.employeeId,
          outcome: passed ? "passed" : "failed",
          method: "visual_check",
          ageAtVerification: input.age,
          documentType: "government_id",
          idempotencyKey: `${input.idempotencyKey}:${policyId}`.slice(0, 200),
        },
      },
    );
    if (!response.success) {
      return { ok: false, passed: false, message: response.error || "ID check could not be recorded." };
    }
  }
  return {
    ok: true,
    passed,
    message: passed ? `ID checked · ${requiredAge}+` : `Under ${requiredAge}. Do not sell.`,
  };
}

/** The customer was refused or walked away: the basket is voided, with the reason kept on it. */
export async function fastCancelBasket(input: {
  businessId: string;
  storeId: string;
  cartId: string;
  reason: string;
  idempotencyKey: string;
}): Promise<{ ok: boolean; message: string }> {
  if (!validScope(input) || !input.cartId || !input.reason.trim()) {
    return { ok: false, message: "Choose a basket." };
  }
  const response = await keystoneClient<{ transitionPosCart: { id: string; status: string } }>(
    `
      mutation FastCancelBasket($input: TransitionPosCartInput!) {
        transitionPosCart(input: $input) { id status }
      }
    `,
    { input: { ...input, nextStatus: "voided" } },
  );
  return response.success
    ? { ok: true, message: "Basket cancelled" }
    : { ok: false, message: response.error || "Basket could not be cancelled." };
}
