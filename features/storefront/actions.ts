"use server";

import { randomBytes, randomUUID } from "node:crypto";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { keystoneClient } from "@/features/dashboard/lib/keystoneClient";
import { passwordResetEmailAvailable } from "@/features/dashboard/lib/authFlow";
import { isCommonPassword } from "./lib/password-rules";
import { catalog, lastWebOrder, openBasket } from "./lib/data";
import { isDuplicateEmail } from "./lib/auth-errors";
import { reorderable } from "./lib/reorder";
import { clearBasket, readBasket, writeBasket } from "./lib/basket-cookies";

const value = (form: FormData, key: string) => String(form.get(key) ?? "").trim();
const basketMutation = `mutation Basket($input: StorefrontBasketInput!) { updateStorefrontBasket(input: $input) }`;
export async function changeBasket(form: FormData) {
  const jar = await cookies();
  const variantId = value(form, "variantId") || undefined;
  const lineId = value(form, "lineId") || undefined;
  const quantity = Number(value(form, "quantity") || "1");
  const stored = readBasket(jar);
  const existingCartId = stored.cartId;
  let cartId = existingCartId ?? randomUUID();
  let token = stored.token ?? randomBytes(32).toString("hex");
  let result = await keystoneClient<{ updateStorefrontBasket: { id: string } | null }>(basketMutation, { input: { cartId, token, variantId, lineId, quantity, claim: true } });
  if ((!result.success || !result.data.updateStorefrontBasket?.id) && existingCartId && variantId && !lineId) {
    // The stored basket expired or belongs to another session: start a fresh one, as E-commerce does.
    cartId = randomUUID();
    token = randomBytes(32).toString("hex");
    result = await keystoneClient<{ updateStorefrontBasket: { id: string } | null }>(basketMutation, { input: { cartId, token, variantId, quantity, claim: true } });
  }
  if (!result.success || !result.data.updateStorefrontBasket?.id) redirect("/basket?error=basket");
  writeBasket(jar, cartId, token);
  revalidatePath("/basket");redirect("/basket");
}
export async function customerAuth(form: FormData) {
  const mode = value(form, "mode");
  const email = value(form, "email").toLowerCase();
  const password = String(form.get("password") ?? "");
  if (mode === "signup") {
    if (isCommonPassword(password, email)) redirect("/account/signup?error=password");
    const result = await keystoneClient(`mutation Signup($data: UserCreateInput!) { createUser(data: $data) { id } }`, { data: { name: value(form, "name"), email, password } });
    if (!result.success) {
      // The unique-constraint failure on User.email is the only detail shown; everything else stays generic.
      if (isDuplicateEmail(result.error)) redirect(`/account/signup?error=exists&email=${encodeURIComponent(email)}`);
      redirect("/account/signup?error=signup");
    }
  }
  const result = await keystoneClient<{ authenticateUserWithPassword: { sessionToken?: string } }>(`mutation Login($email: String!, $password: String!) { authenticateUserWithPassword(email: $email, password: $password) { ... on UserAuthenticationWithPasswordSuccess { sessionToken } } }`, { email, password });
  // A transport or server failure is not a wrong password: say so instead of blaming the credentials.
  if (!result.success) redirect("/account/signin?error=unavailable");
  const token = result.data.authenticateUserWithPassword?.sessionToken;
  if (!token) redirect("/account/signin?error=signin");
  (await cookies()).set("keystonejs-session", token, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/", maxAge: 60 * 60 * 24 * 30 });
  redirect("/account");
}
/** Sends the reset link. The answer is the same whether or not the email has an account. */
export async function customerForgot(form: FormData) {
  const email = value(form, "email").toLowerCase();
  if (!passwordResetEmailAvailable()) redirect("/account/forgot?error=nomail");
  const result = await keystoneClient<{ sendUserPasswordResetLink: boolean }>(`mutation Forgot($email: String!) { sendUserPasswordResetLink(email: $email) }`, { email });
  if (!result.success) redirect("/account/forgot?error=unavailable");
  redirect("/account/forgot?sent=1");
}
/** Sets the new password from the emailed link, then signs the customer in. */
export async function customerReset(form: FormData) {
  const email = value(form, "email").toLowerCase();
  const token = value(form, "token");
  const password = String(form.get("password") ?? "");
  const back = `/account/reset?token=${encodeURIComponent(token)}&email=${encodeURIComponent(email)}`;
  if (isCommonPassword(password, email)) redirect(`${back}&error=password`);
  const result = await keystoneClient<{ redeemUserPasswordResetToken: { code: string } | null }>(`mutation Reset($email: String!, $token: String!, $password: String!) { redeemUserPasswordResetToken(email: $email, token: $token, password: $password) { code } }`, { email, token, password });
  if (!result.success) redirect(`${back}&error=${/password/i.test(result.error ?? "") ? "password" : "unavailable"}`);
  if (result.data.redeemUserPasswordResetToken?.code) redirect("/account/forgot?error=expired");
  const login = await keystoneClient<{ authenticateUserWithPassword: { sessionToken?: string } }>(`mutation Login($email: String!, $password: String!) { authenticateUserWithPassword(email: $email, password: $password) { ... on UserAuthenticationWithPasswordSuccess { sessionToken } } }`, { email, password });
  const session = login.success ? login.data.authenticateUserWithPassword?.sessionToken : undefined;
  if (!session) redirect("/account/signin?reset=1");
  (await cookies()).set("keystonejs-session", session, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/", maxAge: 60 * 60 * 24 * 30 });
  redirect("/account");
}
export async function customerSignout() {
  // Stateless cookies stay valid until they expire, so bump the user's session
  // version first: a copied cookie stops authenticating after sign-out.
  await keystoneClient("mutation { revokeCurrentUserSessions }");
  await keystoneClient("mutation { endSession }");
  const jar = await cookies();
  jar.delete("keystonejs-session");
  clearBasket(jar);
  redirect("/account/signin");
}

/** The list's quantity stepper: sets one item's quantity and stays on the page. */
export async function setBasketQuantity(form: FormData): Promise<{ ok: boolean; message?: string }> {
  const jar = await cookies();
  const variantId = value(form, "variantId") || undefined;
  const lineId = value(form, "lineId") || undefined;
  const quantity = Math.max(0, Math.min(99, Number(value(form, "quantity") || "0") || 0));
  const { cartId: existing, token: proof } = readBasket(jar);
  if (!lineId && quantity === 0) return { ok: true };
  let cartId = existing ?? randomUUID();
  let token = proof ?? randomBytes(32).toString("hex");
  let result = await keystoneClient<{ updateStorefrontBasket: { id: string } | null }>(basketMutation, { input: { cartId, token, variantId: lineId ? undefined : variantId, lineId, quantity, claim: true } });
  const stockError = (r: typeof result) => !r.success && /Sold out|No more in stock/.test(String(r.error || ""));
  if ((!result.success || !result.data.updateStorefrontBasket?.id) && !stockError(result) && existing && variantId && quantity > 0) {
    // The stored basket expired or belongs to another session: start a fresh one.
    cartId = randomUUID();
    token = randomBytes(32).toString("hex");
    result = await keystoneClient<{ updateStorefrontBasket: { id: string } | null }>(basketMutation, { input: { cartId, token, variantId, quantity, claim: true } });
  }
  if (!result.success || !result.data.updateStorefrontBasket?.id) {
    const error = !result.success ? String(result.error || "") : "";
    return { ok: false, message: stockError(result) ? (error.includes("Sold out") ? "Sold out" : "No more in stock") : undefined };
  }
  writeBasket(jar, cartId, token);
  revalidatePath("/", "layout");
  return { ok: true };
}

/** "Reorder last order": puts each item of the shopper's last receipt that the shop still sells online back in the basket. */
export async function reorderLast() {
  const [last, data] = await Promise.all([lastWebOrder(), catalog({ page: 1 })]);
  if (!last || !data?.onlinePickup) redirect("/shop");
  for (const item of reorderable(last, data)) {
    const current = (await openBasket())?.lines.find((line) => line.titleSnapshot === item.title && line.variantTitleSnapshot === item.variantTitle);
    const form = new FormData();
    form.set("variantId", item.variantId);
    if (current) form.set("lineId", current.id);
    form.set("quantity", String(Math.min(99, (current ? Number(current.quantity) : 0) + item.quantity)));
    await setBasketQuantity(form);
  }
  redirect("/basket");
}

type PickupPayment = { clientSecret: string; publishableKey: string; paymentId: string; amountCents: number; currencyCode: string };
async function basketProof() {
  const jar = await cookies();
  const { cartId, token } = readBasket(jar);
  return cartId && token ? { cartId, token } : null;
}
/** Starts the Stripe payment for the shopper's basket; the amount is computed on the server. */
export async function startPickupPayment(): Promise<{ ok: true; payment: PickupPayment } | { ok: false; message: string }> {
  const proof = await basketProof();
  if (!proof) return { ok: false, message: "Your cart is empty" };
  const result = await keystoneClient<{ startStorefrontPickupPayment: PickupPayment }>(`mutation Start($input: StorefrontPickupInput!) { startStorefrontPickupPayment(input: $input) }`, { input: proof });
  if (!result.success) return { ok: false, message: result.error || "Payment could not be started" };
  return { ok: true, payment: result.data.startStorefrontPickupPayment };
}
/** Saves the optional "Email for receipt" on the shopper's basket. It creates and links no account. */
export async function saveReceiptEmail(email: string): Promise<{ ok: true } | { ok: false; message: string }> {
  const proof = await basketProof();
  if (!proof) return { ok: false, message: "Your cart is empty" };
  const result = await keystoneClient<{ setStorefrontReceiptEmail: { ok: boolean } }>(`mutation Receipt($input: StorefrontReceiptEmailInput!) { setStorefrontReceiptEmail(input: $input) }`, { input: { ...proof, email } });
  if (!result.success) return { ok: false, message: result.error || "Enter a valid email address" };
  return { ok: true };
}
/** Saves the pickup time chosen at checkout ("" = as soon as possible). The server checks it against the store's hours. */
export async function savePickupTime(scheduledFor: string): Promise<{ ok: true } | { ok: false; message: string }> {
  const proof = await basketProof();
  if (!proof) return { ok: false, message: "Your cart is empty" };
  const result = await keystoneClient<{ setStorefrontPickupTime: { ok: boolean } }>(`mutation PickupTime($input: StorefrontPickupTimeInput!) { setStorefrontPickupTime(input: $input) }`, { input: { ...proof, scheduledFor: scheduledFor || null } });
  if (!result.success) return { ok: false, message: result.error || "Choose a pickup time" };
  return { ok: true };
}
/** Confirms the payment with the provider and posts the order. Safe to call again. */
export async function settlePickup(): Promise<{ state: "paid" | "processing" | "unpaid" | "error"; message?: string }> {
  const proof = await basketProof();
  if (!proof) return { state: "error", message: "Your cart is empty" };
  const result = await keystoneClient<{ settleStorefrontPickup: { state: "paid" | "processing" | "unpaid" } }>(`mutation Settle($input: StorefrontPickupInput!) { settleStorefrontPickup(input: $input) }`, { input: proof });
  if (!result.success) return { state: "error", message: result.error || "Payment could not be confirmed" };
  if (result.data.settleStorefrontPickup.state === "paid") revalidatePath("/account");
  return { state: result.data.settleStorefrontPickup.state };
}
export async function removeBasketLine(form: FormData) {
  const lineId = value(form, "lineId");
  const quantity = Number(value(form, "quantity") || "0");
  const proof = await basketProof();
  if (!proof || !lineId) redirect("/basket?error=basket");
  const result = await keystoneClient(basketMutation, { input: { ...proof, lineId, quantity } });
  revalidatePath("/basket");
  redirect(result.success ? "/basket" : "/basket?error=basket");
}
/** A finished order starts a fresh basket next time. */
export async function startNewBasket() {
  const jar = await cookies();
  clearBasket(jar);
  redirect("/shop");
}
