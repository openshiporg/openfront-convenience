import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { ArrowLeft, ArrowRight, CircleCheck, Clock, Info, ShoppingBag } from "lucide-react";

import { ShopShell } from "../components/ShopShell";
import { Price } from "../components/Price";
import { CategoryRail, CheckoutDock, SidePanel } from "../components/Aside";
import { ProductPhoto, ProductRow, categoryHref, lineFor, priceOf, variantSize, type Product } from "../components/ProductRow";
import { Stepper } from "../components/Stepper";
import { ReorderBanner } from "../components/Reorder";
import { basket, catalog, openBasket, currentCustomer, customerHistory, customerRewards, firstPage, history, lastWebOrder, money, pickupOrder, type Basket } from "../lib/data";
import { CheckoutPickup } from "../components/PickupTimePicker";
import { PickupState, PickupWhen } from "../components/PickupTiming";
import { getPickupTimes, getPublicStorefrontProjection } from "../lib/public-storefront";
import { pickupTimeFull } from "../lib/pickup-slots";
import { customerAuth, customerForgot, customerReset, customerSignout, removeBasketLine, startNewBasket } from "../actions";
import { storefrontTitle } from "../lib/metadata";
import { shortRef } from "@/features/platform/lib/labels";

export const shopMetadata = () => storefrontTitle("Shop");
export const accountMetadata = () => storefrontTitle("Account");
export async function accountAuthMetadata({ params }: { params: Promise<{ mode: string }> }) {
  const { mode } = await params;
  return storefrontTitle(mode === "signup" ? "Create account" : mode === "forgot" || mode === "reset" ? "Reset password" : "Sign in");
}
export async function productMetadata({ params }: { params: Promise<{ productId: string }> }) {
  const { productId } = await params;
  const data = await catalog({ productId });
  return storefrontTitle(data?.products[0]?.title ?? "Product");
}

type Search = Promise<{ q?: string; category?: string; page?: string; error?: string; from?: string; email?: string; token?: string; sent?: string; reset?: string }>;
// Error codes map to fixed text; the query string is never rendered.
const errorMessages: Record<string, string> = {
  basket: "Cart could not be updated",
  paid: "This basket has already been paid. Check your order before shopping again.",
  processing: "Payment is processing. Wait for confirmation before editing your cart.",
  unresolved: "Payment could not be verified. Contact the store before paying again.",
  signup: "Account could not be created",
  exists: "An account with this email already exists.",
  unavailable: "Sign in is unavailable right now. Try again in a moment.",
  signin: "Email or password incorrect",
  password: "Choose a less common password of at least 10 characters",
  expired: "That reset link has expired or was already used. Send a new one.",
  nomail: "This store cannot send email right now. Ask at the counter and staff can set a new password for you.",
};
const errorMessage = (code?: string) => (code ? errorMessages[code] : undefined);

function Alert({ message }: { message?: string }) {
  if (!message) return null;
  return (
    <p role="alert" className="sf-alert">
      <span className="sf-dot" data-tone="danger" aria-hidden="true" />
      {message}
    </p>
  );
}

const orderTone = (status: string) =>
  /complete|paid|fulfilled/.test(status) ? "ok" : /void|cancel|refund|fail/.test(status) ? "danger" : "warn";
const statusLabel = (status: string) => {
  const text = status.replaceAll("_", " ");
  return text[0]?.toUpperCase() + text.slice(1);
};
/** What the customer needs to know about an order: where it is, or what was refunded. */
const orderState = (order: { status: string; pickupStatus?: string; scheduledFor?: string | null }, timeZone?: string | null) => {
  if (order.status === "partially_refunded") return { tone: "warn", label: "Partly refunded" };
  // An order placed ahead says when it will be ready until that time comes.
  if (order.status === "completed" && order.pickupStatus === "ready_for_pickup" && order.scheduledFor && new Date(order.scheduledFor).getTime() > Date.now()) {
    return { tone: "warn", label: `Pickup ${new Date(order.scheduledFor).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: timeZone || undefined })}` };
  }
  if (order.status === "completed" && order.pickupStatus === "ready_for_pickup") return { tone: "warn", label: "Ready for pickup" };
  if (order.status === "completed" && order.pickupStatus === "picked_up") return { tone: "ok", label: "Picked up" };
  return { tone: orderTone(order.status), label: statusLabel(order.status) };
};
const quantityLabel = (value: string) => String(Number(value));
export const receiptMetadata = () => storefrontTitle("Receipt");
export const pickupMetadata = () => storefrontTitle("Order placed");
export const basketMetadata = () => storefrontTitle("Cart");
export const checkoutMetadata = () => storefrontTitle("Checkout");
const itemCount = (n: number) => `${n} ${n === 1 ? "item" : "items"}`;

/** How buying works here, said once where it matters. */
function CounterNote({ arrived = false, onlinePickup = false }: { arrived?: boolean; onlinePickup?: boolean }) {
  return (
    <p role={arrived ? "status" : undefined} className="sf-note" data-arrived={arrived || undefined}>
      <Info aria-hidden="true" className="sf-icon" />
      <span>
        {onlinePickup ? (
          "Order online and pay by card, then pick up in store. Age-restricted items are sold in store only."
        ) : (
          <>
            {arrived ? <strong>Online ordering is not open yet. </strong> : null}
            Prices here are the shelf prices. Pick items up in store and pay at the counter.
          </>
        )}
      </span>
    </p>
  );
}

// Match storefrontCatalog's page ceiling before sending the GraphQL Int.
const maxCatalogPage = 10_000;
type ShopSearch = Partial<Record<"q" | "category" | "page" | "from", string | string[]>>;
const firstValue = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) ?? "";

export async function ShopPage({ searchParams }: { searchParams: Promise<ShopSearch> }) {
  const search = await searchParams;
  const query = firstValue(search.q).trim().slice(0, 100);
  const category = firstValue(search.category).trim().slice(0, 100);
  const rawPage = firstValue(search.page);
  const page = /^\d+$/.test(rawPage) ? Math.min(maxCatalogPage, Math.max(1, Number(rawPage))) : 1;
  const [data, projection, current, lastOrder] = await Promise.all([
    catalog({ search: query || undefined, category: category || undefined, page }),
    getPublicStorefrontProjection(),
    openBasket(),
    lastWebOrder(),
  ]);
  const products = data?.products ?? [];
  const pages = data ? Math.min(maxCatalogPage, Math.max(1, Math.ceil(data.total / data.pageSize))) : 1;
  const onlinePickup = Boolean(data?.onlinePickup);
  const from = search.from === "basket" || search.from === "checkout" ? search.from : undefined;
  const arrived = Boolean(from);
  const href = (next: { page?: number; from?: string }) => {
    const params = new URLSearchParams();
    if (query) params.set("q", query);
    if (category) params.set("category", category);
    if (next.page && next.page > 1) params.set("page", String(next.page));
    if (next.from) params.set("from", next.from);
    const value = params.toString();
    return value ? `/shop?${value}` : "/shop";
  };
  // A bookmarked page can disappear when the matching catalog shrinks.
  if (data && page > pages) redirect(href({ page: pages, from }));
  const shopQuery = href({ page }).split("?")[1];
  const madeInStore = new Set(projection.categories.flatMap((entry) => entry.products.filter((product) => product.preparedFood).map((product) => product.id)));
  const reorderData = lastOrder ? await firstPage() : null;
  return (
    <ShopShell active={category} query={query}>
      <div className="sf-layout sf-layout--panel">
        <CategoryRail categories={data?.categories ?? []} active={category} title="Categories" />
        <section className="sf-list" aria-labelledby="sf-list-title">
          <div className="sf-listhead">
            <h1 id="sf-list-title" className="sf-listhead__title">
              {query ? (
                <>
                  Results for <q>{query}</q>
                </>
              ) : (
                category || "All products"
              )}
            </h1>
            {data ? <span className="sf-listhead__count sf-num">{itemCount(data.total)}</span> : null}
            {query ? (
              <Link href={category ? categoryHref(category) : "/shop"} className="sf-link">
                Clear search
              </Link>
            ) : null}
          </div>
          {arrived ? <CounterNote arrived onlinePickup={onlinePickup} /> : null}
          {!query && page === 1 ? <ReorderBanner order={lastOrder} data={reorderData} /> : null}
          {products.length && data ? (
            <ul className="sf-rows sf-rows--compact">
              {products.map((product, index) => (
                <ProductRow
                  key={product.id}
                  product={product}
                  currency={data.currency}
                  lines={current?.lines ?? []}
                  onlinePickup={onlinePickup}
                  madeInStore={madeInStore.has(product.id)}
                  eager={index < 4}
                  shopQuery={shopQuery}
                />
              ))}
            </ul>
          ) : (
            <p role="status" className="sf-empty">
              <span className="sf-dot" data-tone="muted" aria-hidden="true" />
              {data ? "No products found" : "Products could not be loaded"}
              {data && (query || category || page > 1) ? (
                <Link href="/shop" className="sf-link">
                  See all products
                </Link>
              ) : null}
            </p>
          )}
          {pages > 1 ? (
            <nav className="sf-pager" aria-label="Pages">
              {page > 1 ? (
                <Link href={href({ page: page - 1 })} className="sf-ctl" aria-label="Previous page">
                  <ArrowLeft aria-hidden="true" className="sf-icon" />
                </Link>
              ) : null}
              <span className="sf-ctl sf-num" aria-current="page">
                {page} / {pages}
              </span>
              {page < pages ? (
                <Link href={href({ page: page + 1 })} className="sf-ctl" aria-label="Next page">
                  <ArrowRight aria-hidden="true" className="sf-icon" />
                </Link>
              ) : null}
            </nav>
          ) : null}
        </section>
        <SidePanel basket={current} onlinePickup={onlinePickup} location={projection.location} />
      </div>
      {onlinePickup ? <CheckoutDock basket={current} /> : null}
    </ShopShell>
  );
}

const stockLabel = { in_stock: { tone: "ok", label: "In stock" }, ask: { tone: "muted", label: "Ask in store for stock" }, sold_out: { tone: "muted", label: "Sold out" } } as const;

export async function ProductPage({ params, searchParams }: { params: Promise<{ productId: string }>; searchParams?: Promise<ShopSearch> }) {
  const { productId } = await params;
  const [data, projection, current] = await Promise.all([catalog({ productId }), getPublicStorefrontProjection(), openBasket()]);
  const product = data?.products[0];
  if (!product || !data) notFound();
  const onlinePickup = Boolean(data.onlinePickup);
  const origin = await searchParams;
  const back = new URLSearchParams();
  const query = firstValue(origin?.q).trim().slice(0, 100);
  const category = firstValue(origin?.category).trim().slice(0, 100);
  const page = firstValue(origin?.page);
  if (query) back.set("q", query);
  if (category) back.set("category", category);
  if (/^[0-9]+$/.test(page) && Number(page) > 1 && Number(page) <= maxCatalogPage) back.set("page", page);
  const single = product.variants.length === 1;
  const madeInStore = projection.categories.some((category) => category.products.some((entry) => entry.id === product.id && entry.preparedFood));
  const related = await catalog({ category: product.category });
  const others = (related?.products ?? []).filter((entry) => entry.id !== product.id).slice(0, 4);
  return (
    <ShopShell active={product.category}>
      <div className="sf-layout sf-layout--panel">
        <CategoryRail categories={data.categories} active={product.category} title="Categories" />
        <section className="sf-list" aria-labelledby="sf-product-title">
          <Link href={back.size ? `/shop?${back}` : categoryHref(product.category)} className="sf-back">
            <ArrowLeft aria-hidden="true" className="sf-icon" />
            {query ? "Search results" : back.size && category !== product.category ? "Shop" : product.category}
          </Link>
          <article className="sf-product">
            <ProductPhoto product={product} className="sf-product__photo" eager />
            <div className="sf-product__body">
              <h1 id="sf-product-title" className="sf-product__title">
                {product.title}
              </h1>
              <p className="sf-row__cat">
                {product.category}
                {madeInStore ? <span className="sf-row__mark"> · Made in store</span> : null}
              </p>
              {product.description ? <p className="sf-product__description">{product.description}</p> : null}
              <ul className="sf-sizes" aria-label={single ? "Price" : "Sizes"}>
                {product.variants.map((variant) => {
                  const price = priceOf([variant]);
                  const size = variantSize(variant, product.title) || (single ? "" : variant.title);
                  const stock = price && variant.availability !== "untracked" ? stockLabel[variant.availability] : null;
                  const line = lineFor(current?.lines ?? [], product, variant);
                  return (
                    <li key={variant.id} className="sf-size">
                      <span className="sf-size__name">
                        {size || "Each"}
                        {stock ? (
                          <span className="sf-size__stock">
                            <span className="sf-dot" data-tone={stock.tone} aria-hidden="true" />
                            {stock.label}
                          </span>
                        ) : null}
                      </span>
                      <span className="sf-size__price">{price ? <Price cents={price.from} currency={data.currency} /> : <span className="sf-row__ask">Price in store</span>}</span>
                      {onlinePickup && price && (variant.availability !== "sold_out" || line) ? (
                        <Stepper variantId={variant.id} lineId={line?.id ?? null} quantity={line ? Number(line.quantity) : 0} name={`${product.title}${size ? ` ${size}` : ""}`} />
                      ) : null}
                    </li>
                  );
                })}
              </ul>
              <CounterNote onlinePickup={onlinePickup} />
            </div>
          </article>
          {others.length && related ? (
            <section className="sf-related" aria-labelledby="sf-related-title">
              <h2 id="sf-related-title" className="sf-related__title">
                More in {product.category}
              </h2>
              <ul className="sf-rows sf-rows--compact">
                {others.map((entry) => (
                  <ProductRow key={entry.id} product={entry} currency={related.currency} lines={current?.lines ?? []} onlinePickup={onlinePickup} />
                ))}
              </ul>
            </section>
          ) : null}
        </section>
        <SidePanel basket={current} onlinePickup={onlinePickup} location={projection.location} />
      </div>
    </ShopShell>
  );
}

const pickupPlace = (location: { addressLine1?: string; name?: string } | null) => location?.addressLine1 || location?.name || "the store";

/** One basket line: photo, name and size, the stepper, and the line total. */
function BasketLine({ line, product, currency }: { line: Basket["lines"][number]; product: Product | undefined; currency: string }) {
  return (
    <li className="sf-bline">
      {product ? <ProductPhoto product={product} className="sf-photo" /> : <span className="sf-photo sf-photo--none" aria-hidden="true" />}
      <div className="sf-bline__body">
        <p className="sf-bline__name">{product ? <Link href={`/shop/${product.id}`}>{line.titleSnapshot}</Link> : line.titleSnapshot}</p>
        <p className="sf-bline__each sf-num">
          {line.variantTitleSnapshot && line.variantTitleSnapshot !== line.titleSnapshot ? `${line.variantTitleSnapshot} · ` : ""}
          {money(line.unitPriceCents, currency)} each
        </p>
      </div>
      <Stepper variantId="" lineId={line.id} quantity={Number(line.quantity)} name={line.titleSnapshot} />
      {/* Before tax, so the lines add up to the Subtotal below */}
      <span className="sf-bline__total sf-num">{money(line.subtotalCents ?? line.totalCents, currency)}</span>
      <form action={removeBasketLine} className="sf-bline__remove">
        <input type="hidden" name="lineId" value={line.id} />
        <input type="hidden" name="quantity" value="0" />
        <button className="sf-link" aria-label={`Remove ${line.titleSnapshot}`}>
          Remove
        </button>
      </form>
    </li>
  );
}

/** Subtotal, tax, total: the money block shared by basket and checkout. */
function Totals({ basket: current, label = "Total" }: { basket: Basket; label?: string }) {
  return (
    <dl className="sf-totals">
      <div>
        <dt>Subtotal</dt>
        <dd className="sf-num">{money(current.subtotalCents, current.currencyCode)}</dd>
      </div>
      <div>
        <dt>Tax</dt>
        <dd className="sf-num">{money(current.taxCents, current.currencyCode)}</dd>
      </div>
      <div className="sf-totals__grand">
        <dt>{label}</dt>
        <dd className="sf-num">{money(current.totalCents, current.currencyCode)}</dd>
      </div>
    </dl>
  );
}

export async function BasketPage({ searchParams }: { searchParams: Search }) {
  const [search, data, current, projection] = await Promise.all([searchParams, firstPage(), openBasket(), getPublicStorefrontProjection()]);
  if (!data?.onlinePickup) redirect("/shop?from=basket");
  const lines = current?.lines ?? [];
  const count = lines.reduce((sum, line) => sum + Number(line.quantity), 0);
  const productFor = (title: string) => data.products.find((product) => product.title === title);
  return (
    <ShopShell>
      <div className="sf-page sf-page--wide">
        <PageHead title="Your Cart">{lines.length ? <span className="sf-listhead__count sf-num">{itemCount(count)}</span> : null}</PageHead>
        <Alert message={errorMessage(search.error)} />
        {lines.length && current ? (
          <div className="sf-checkout">
            <section aria-label="Cart items">
              <ul className="sf-blines">
                {lines.map((line) => (
                  <BasketLine key={line.id} line={line} product={productFor(line.titleSnapshot)} currency={current.currencyCode} />
                ))}
              </ul>
              <Link href="/shop" className="sf-back">
                <ArrowLeft aria-hidden="true" className="sf-icon" />
                Keep shopping
              </Link>
            </section>
            <aside className="sf-card sf-summary" aria-label="Order summary">
              <p className="sf-panelr__label">Subtotal</p>
              <p className="sf-panelr__sum sf-num">{money(current.subtotalCents, current.currencyCode)}</p>
              <p className="sf-panelr__note">
                <Clock aria-hidden="true" className="sf-icon" />
                <PickupWhen place={pickupPlace(projection.location)} hours={projection.location?.hours} timeZone={projection.location?.timezone} />
              </p>
              <Totals basket={current} />
              <Link href="/checkout" className="sf-btn sf-btn--wide sf-btn--big">
                Checkout
              </Link>
              <p className="sf-summary__fine">Pay by card now. Age-restricted items are sold in store only.</p>
            </aside>
          </div>
        ) : (
          <div className="sf-emptycard">
            <ShoppingBag aria-hidden="true" className="sf-emptycard__icon" />
            <p>Your cart is empty</p>
            <Link href="/shop" className="sf-btn">
              Start shopping
            </Link>
          </div>
        )}
      </div>
    </ShopShell>
  );
}

export async function CheckoutPage() {
  const [data, current, projection, user, times] = await Promise.all([firstPage(), basket(), getPublicStorefrontProjection(), currentCustomer(), getPickupTimes()]);
  if (!data?.onlinePickup) redirect("/shop?from=checkout");
  if (current?.status === "converted") redirect("/checkout/complete");
  if (!current || !current.lines.length) redirect("/basket");
  const productFor = (title: string) => data.products.find((product) => product.title === title);
  return (
    <ShopShell>
      <div className="sf-page sf-page--wide">
        <Link href="/basket" className="sf-back">
          <ArrowLeft aria-hidden="true" className="sf-icon" />
          Cart
        </Link>
        <PageHead title="Checkout" />
        <div className="sf-checkout">
          <div className="sf-checkout__main">
            <CheckoutPickup
              key={JSON.stringify([current.id, current.totalCents, current.currencyCode, current.revision])}
              quote={{ cartId: current.id, amountCents: current.totalCents, currencyCode: current.currencyCode, revision: current.revision }}
              total={money(current.totalCents, current.currencyCode)}
              defaultEmail={user?.email ?? ""}
              place={pickupPlace(projection.location)}
              times={{ openNow: times.openNow, leadMinutes: times.leadMinutes, timeZoneName: times.timeZoneName, groups: times.groups }}
              saved={current.scheduledFor}
            />
          </div>
          <aside className="sf-card sf-summary" aria-label="Order summary">
            <h2 className="sf-section__title">Order</h2>
            <ul className="sf-mini">
              {current.lines.map((line) => {
                const product = productFor(line.titleSnapshot);
                return (
                  <li key={line.id}>
                    {product ? <ProductPhoto product={product} className="sf-photo" /> : <span className="sf-photo sf-photo--none" aria-hidden="true" />}
                    <span className="sf-mini__name">
                      {line.titleSnapshot}
                      <span className="sf-muted sf-num"> × {quantityLabel(line.quantity)}</span>
                    </span>
                    <span className="sf-num">{money(line.subtotalCents ?? line.totalCents, current.currencyCode)}</span>
                  </li>
                );
              })}
            </ul>
            <Totals basket={current} />
          </aside>
        </div>
      </div>
    </ShopShell>
  );
}

export async function PickupCompletePage({ searchParams }: { searchParams?: Promise<{ cart?: string; token?: string }> } = {}) {
  const link = searchParams ? await searchParams : undefined;
  const [order, projection] = await Promise.all([pickupOrder(link), getPublicStorefrontProjection()]);
  if (!order) redirect("/shop");
  const pickedUp = order.pickupStatus === "picked_up";
  const closed = order.status === "refunded" || order.status === "voided";
  const partlyRefunded = order.status === "partially_refunded";
  const closedLabel = order.status === "voided" ? "Order cancelled" : closed ? "Order refunded" : undefined;
  return (
    <ShopShell>
      <div className="sf-page">
        <section className="sf-card sf-placed" aria-labelledby="sf-placed-title">
          <CircleCheck aria-hidden="true" className="sf-placed__mark" />
          <h1 id="sf-placed-title" className="sf-listhead__title">
            {closed ? closedLabel : "Order placed"}
          </h1>
          <PickupState pickedUp={pickedUp} closedLabel={closedLabel} hours={projection.location?.hours} timeZone={projection.location?.timezone} scheduledFor={order.scheduledFor} />
          <p className="sf-placed__no sf-num">{shortRef(order.receiptNumber)}</p>
          {closed ? null : (
            <p className="sf-muted">
              {order.scheduledFor && !pickedUp ? `Your order will be ready ${pickupTimeFull(order.scheduledFor, projection.location?.timezone)}. ` : ""}
              Show this order number at the counter at {pickupPlace(projection.location)}.
            </p>
          )}
          {partlyRefunded ? <p className="sf-muted">Part of this order was refunded: {money(order.refundedCents, order.currencyCode)}.</p> : null}
          <ul className="sf-lines sf-placed__lines">
            {order.lines.map((line, index) => (
              <li key={index}>
                <span>
                  <span className="sf-num sf-muted">{quantityLabel(line.quantity)}×</span> {line.titleSnapshot}
                </span>
                <span className="sf-num">{money(line.subtotalCents ?? line.totalCents, order.currencyCode)}</span>
              </li>
            ))}
          </ul>
          <dl className="sf-receipt__total">
            <dt>Subtotal</dt>
            <dd className="sf-num">{money(order.subtotalCents, order.currencyCode)}</dd>
            <dt>Tax</dt>
            <dd className="sf-num">{money(order.taxCents, order.currencyCode)}</dd>
            <dt>Paid</dt>
            <dd className="sf-figure sf-num">{money(order.totalCents, order.currencyCode)}</dd>
          </dl>
          {closed ? (
            <dl className="sf-receipt__total">
              <dt>Refunded</dt>
              <dd className="sf-figure sf-num">{money(order.refundedCents || order.totalCents, order.currencyCode)}</dd>
            </dl>
          ) : null}
          <form action={startNewBasket}>
            <button className="sf-btn sf-btn--wide sf-btn--big">Continue shopping</button>
          </form>
        </section>
      </div>
    </ShopShell>
  );
}

const shortDate = (value: string) => new Date(value).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

function PageHead({ title, children }: { title: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="sf-listhead">
      <h1 className="sf-listhead__title">{title}</h1>
      {children}
    </div>
  );
}

export async function AccountPage() {
  const user = await currentCustomer();
  const [orders, accounts, projection] = await Promise.all([customerHistory(), customerRewards(), getPublicStorefrontProjection()]);
  const timeZone = projection.location?.timezone;
  return (
    <ShopShell>
      <div className="sf-page">
        <PageHead title="Account" />
        {user ? (
          <section className="sf-card sf-profile" aria-label="Profile">
            <div>
              <p className="sf-profile__name">{user.name}</p>
              <p className="sf-muted">{user.email}</p>
            </div>
            <form action={customerSignout}>
              <button className="sf-btn sf-btn--quiet">Sign out</button>
            </form>
          </section>
        ) : (
          <section className="sf-card sf-profile" aria-label="Sign in">
            <p className="sf-muted">Sign in to see your points and receipts.</p>
            <div className="sf-actions">
              <Link href="/account/signin" className="sf-btn">
                Sign in
              </Link>
              <Link href="/account/signup" className="sf-btn sf-btn--quiet">
                Create account
              </Link>
            </div>
          </section>
        )}
        {user ? (
          <section className="sf-section" aria-labelledby="sf-rewards-title">
            <h2 id="sf-rewards-title" className="sf-section__title">
              Rewards
            </h2>
            {accounts.length ? (
              <ul className="sf-stack">
                {accounts.map((account) => (
                  <li className="sf-card sf-reward" key={account.id}>
                    <div className="sf-card__head">
                      <h3>{account.program?.name ?? "Rewards"}</h3>
                      <span className="sf-state">
                        <span className="sf-dot" data-tone={account.status === "active" ? "ok" : "warn"} aria-hidden="true" />
                        {account.status === "active" ? "Active" : "Paused"}
                      </span>
                      <span className="sf-muted sf-num">{shortRef(account.accountNumber)}</span>
                    </div>
                    <p className="sf-reward__balance">
                      <span className="sf-figure sf-num">{account.pointsBalance ?? 0}</span> points
                    </p>
                    {account.program ? (
                      <p className="sf-muted">
                        <span className="sf-num">{account.program.redemptionPoints}</span> points ={" "}
                        <span className="sf-num">{money(account.program.redemptionValueCents, account.currencyCode)}</span>
                      </p>
                    ) : null}
                    {account.entries.length ? (
                      <ul className="sf-lines">
                        {account.entries.map((entry, index) => (
                          <li key={index}>
                            <span>
                              {statusLabel(entry.type)}
                              {entry.occurredAt ? (
                                <span className="sf-muted"> · {new Date(entry.occurredAt).toLocaleDateString("en-US", { month: "short", day: "numeric" })}</span>
                              ) : null}
                            </span>
                            <span className="sf-num">
                              {entry.pointsDelta > 0 ? "+" : ""}
                              {entry.pointsDelta}
                            </span>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="sf-empty">
                <span className="sf-dot" data-tone="muted" aria-hidden="true" />
                No rewards account linked
              </p>
            )}
          </section>
        ) : null}
        <section className="sf-section" id="receipts" aria-labelledby="sf-orders-title">
          <h2 id="sf-orders-title" className="sf-section__title">
            Receipts {orders.length ? <span className="sf-listhead__count sf-num">{orders.length}</span> : null}
          </h2>
          {orders.length ? (
            <ul className="sf-orders">
              {orders.map((order) => (
                <li key={order.id}>
                  <Link className="sf-order" href={`/account/receipts/${order.id}`}>
                    <span className="sf-order__main">
                      <span className="sf-order__no sf-num">{shortRef(order.receiptNumber)}</span>
                      <span className="sf-muted">
                        {itemCount(order.lines.length)}
                        {order.completedAt ? ` · ${shortDate(order.completedAt)}` : ""}
                      </span>
                    </span>
                    <span className="sf-state">
                      <span className="sf-dot" data-tone={orderState(order, timeZone).tone} aria-hidden="true" />
                      {orderState(order, timeZone).label}
                    </span>
                    <span className="sf-order__total sf-num">{money(order.totalCents, order.currencyCode)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <p className="sf-empty">
              <span className="sf-dot" data-tone="muted" aria-hidden="true" />
              {user ? "No receipts yet" : "Sign in to view receipts from counter purchases"}
            </p>
          )}
        </section>
      </div>
    </ShopShell>
  );
}

export async function ReceiptPage({ params }: { params: Promise<{ saleId: string }> }) {
  const { saleId } = await params;
  const user = await currentCustomer();
  if (!user) redirect("/account/signin");
  const [[order], projection] = await Promise.all([history(saleId), getPublicStorefrontProjection()]);
  if (!order) notFound();
  const state = orderState(order, projection.location?.timezone);
  return (
    <ShopShell>
      <div className="sf-page">
        <Link href="/account" className="sf-back">
          <ArrowLeft aria-hidden="true" className="sf-icon" />
          Account
        </Link>
        <PageHead title={<span className="sf-num">{shortRef(order.receiptNumber)}</span>}>
          <span className="sf-state">
            <span className="sf-dot" data-tone={state.tone} aria-hidden="true" />
            {state.label}
          </span>
        </PageHead>
        <section className="sf-card sf-receipt" aria-label="Receipt">
          <ul className="sf-lines">
            {order.lines.map((line, index) => (
              <li key={index}>
                <span>
                  <span className="sf-num sf-muted">{quantityLabel(line.quantity)}×</span> {line.titleSnapshot}
                  {line.variantTitleSnapshot ? <span className="sf-muted"> · {line.variantTitleSnapshot}</span> : null}
                </span>
                <span className="sf-num">{money(line.subtotalCents ?? line.totalCents, order.currencyCode)}</span>
              </li>
            ))}
          </ul>
          <dl className="sf-totals sf-receipt__sums">
            <div>
              <dt>Subtotal</dt>
              <dd className="sf-num">{money(order.subtotalCents, order.currencyCode)}</dd>
            </div>
            {order.discountCents ? (
              <div>
                <dt>Discount</dt>
                <dd className="sf-num">−{money(order.discountCents, order.currencyCode)}</dd>
              </div>
            ) : null}
            <div>
              <dt>Tax</dt>
              <dd className="sf-num">{money(order.taxCents, order.currencyCode)}</dd>
            </div>
            <div className="sf-totals__grand">
              <dt>Total</dt>
              <dd className="sf-num">{money(order.totalCents, order.currencyCode)}</dd>
            </div>
            {order.refundedCents ? (
              <div>
                <dt>Refunded</dt>
                <dd className="sf-num">−{money(order.refundedCents, order.currencyCode)}</dd>
              </div>
            ) : null}
          </dl>
          {order.scheduledFor ? <p className="sf-muted sf-receipt__when">Pickup time: {pickupTimeFull(order.scheduledFor, projection.location?.timezone)}</p> : null}
          {order.completedAt ? (
            <p className="sf-muted sf-receipt__when">
              {new Date(order.completedAt).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: projection.location?.timezone || undefined })}
            </p>
          ) : null}
        </section>
      </div>
    </ShopShell>
  );
}

export async function AccountAuthPage({ params, searchParams }: { params: Promise<{ mode: string }>; searchParams: Search }) {
  const [{ mode }, search] = await Promise.all([params, searchParams]);
  if (!["signin", "signup", "forgot", "reset"].includes(mode)) notFound();
  if (await currentCustomer()) redirect("/account");
  if (mode === "forgot" || mode === "reset") {
    const choosing = mode === "reset" && Boolean(search.token && search.email);
    if (mode === "reset" && !choosing) redirect("/account/forgot");
    return (
      <ShopShell>
        <section className="sf-auth">
          <Link href="/account/signin" className="sf-back">
            <ArrowLeft aria-hidden="true" className="sf-icon" />
            Sign in
          </Link>
          <h1 className="sf-listhead__title">{choosing ? "Choose a new password" : "Reset password"}</h1>
          <Alert message={errorMessage(search.error)} />
          {search.sent ? (
            <p role="status" className="sf-note">
              <span className="sf-dot" data-tone="ok" aria-hidden="true" />
              If that email has an account, a reset link is on its way. It works for 10 minutes.
            </p>
          ) : null}
          {choosing ? (
            <form className="sf-card sf-form" action={customerReset}>
              <input type="hidden" name="token" value={search.token} />
              <input type="hidden" name="email" value={search.email} />
              <p className="sf-muted">For {search.email?.slice(0, 254)}</p>
              <label className="sf-field">
                <span>New password</span>
                <input name="password" type="password" autoComplete="new-password" minLength={10} maxLength={1000} required />
              </label>
              <button className="sf-btn sf-btn--wide sf-btn--big">Save password</button>
            </form>
          ) : (
            <form className="sf-card sf-form" action={customerForgot}>
              <label className="sf-field">
                <span>Email</span>
                <input name="email" type="email" autoComplete="email" maxLength={254} required />
              </label>
              <button className="sf-btn sf-btn--wide sf-btn--big">{search.sent ? "Send again" : "Email me a reset link"}</button>
            </form>
          )}
        </section>
      </ShopShell>
    );
  }
  const signup = mode === "signup";
  return (
    <ShopShell>
      <section className="sf-auth">
        <nav className="sf-switch" aria-label="Account">
          <Link href="/account/signin" aria-current={!signup ? "page" : undefined}>
            Sign in
          </Link>
          <Link href="/account/signup" aria-current={signup ? "page" : undefined}>
            Create account
          </Link>
        </nav>
        <h1 className="sf-listhead__title">{signup ? "Create account" : "Sign in"}</h1>
        <Alert message={errorMessage(search.error)} />
        {!signup && search.reset ? (
          <p role="status" className="sf-note">
            <span className="sf-dot" data-tone="ok" aria-hidden="true" />
            Password saved. Sign in with it.
          </p>
        ) : null}
        {signup && search.error === "exists" ? (
          <p className="sf-muted">
            Already have an account?{" "}
            <Link href="/account/signin" className="sf-link">
              Sign in
            </Link>
          </p>
        ) : null}
        <form className="sf-card sf-form" action={customerAuth}>
          <input type="hidden" name="mode" value={mode} />
          {signup ? (
            <label className="sf-field">
              <span>Name</span>
              <input name="name" autoComplete="name" maxLength={100} required />
            </label>
          ) : null}
          <label className="sf-field">
            <span>Email</span>
            <input name="email" type="email" autoComplete="email" defaultValue={signup && search.error === "exists" ? search.email?.slice(0, 254) : undefined} required />
          </label>
          <label className="sf-field">
            <span>Password</span>
            <input
              name="password"
              type="password"
              autoComplete={signup ? "new-password" : "current-password"}
              minLength={signup ? 10 : undefined}
              maxLength={1000}
              required
            />
          </label>
          <button className="sf-btn sf-btn--wide sf-btn--big">{signup ? "Create account" : "Sign in"}</button>
        </form>
        {signup ? null : (
          <p className="sf-auth__more">
            <Link href="/account/forgot" className="sf-link">
              Forgot password?
            </Link>
          </p>
        )}
      </section>
    </ShopShell>
  );
}
