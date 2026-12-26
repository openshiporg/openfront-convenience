// Purchasing lookups: a search that finds nothing says so where it was made; a failed read, an invalid search and no search never do.
// The real page, page kit, search rules and server projection over in-memory rows. Replaced: the GraphQL transport, Next, the page
// frame, server actions and pickers. No database, network or purchasing action.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

const root = path.join(__dirname, "..");
const h = React.createElement;
function loader(ports) {
  const cache = new Map();
  const load = (file) => {
    if (cache.has(file)) return cache.get(file);
    const out = {};
    cache.set(file, out);
    const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
      fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    });
    Function("exports", "require", outputText)(out, (id) => {
      const base = id.startsWith("@/") ? path.join(root, id.slice(2)) : id.startsWith(".") ? path.resolve(path.dirname(file), id) : null;
      const key = base ? path.relative(root, base) : id;
      if (key in ports) return ports[key];
      if (!base) return require(id);
      const found = [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")].find((candidate) => fs.existsSync(candidate));
      assert.ok(found, `Missing ${key}`);
      return load(found);
    });
    return out;
  };
  return (file) => load(path.join(root, file));
}

const { conveniencePlatformProjection } = loader({ "features/keystone/mutations/pickupOperations": { reconcileOpenPickupPayments: async () => {} } })("features/keystone/mutations/platformProjection.ts");
const matches = (row, where = {}) => Object.entries(where).every(([key, want]) => {
  if (key === "OR") return want.some((part) => matches(row, part));
  if (want === undefined || !(key in row)) return true;
  if (want === null || typeof want !== "object") return row[key] === want;
  if ("is" in want) return matches(row[key], want.is);
  if ("contains" in want) return row[key].toLowerCase().includes(want.contains.toLowerCase());
  if ("equals" in want) return row[key].toLowerCase() === want.equals.toLowerCase();
  return true;
});
const TABLES = {
  business: [{ id: "shop", name: "Corner", status: "active" }],
  store: [{ id: "here", name: "Main", businessId: "shop", currencyCode: "USD", timezone: "UTC", status: "active" }],
  vendor: [{ id: "v1", name: "Harbor Foods", vendorNumber: "V-10", businessId: "shop" }],
  vendorItem: [{ id: "i1", vendorSku: "COLA-24", unitCostCents: 900, vendorId: "v1", variantId: "p1", businessId: "shop" }],
  productVariant: [{ id: "p1", title: "Can", sku: "COLA", product: { title: "Cola" }, businessId: "shop" }],
  purchaseOrder: [{ id: "o1", poNumber: "PO-1", status: "draft", totalCents: 900, createdAt: new Date(0), vendor: { name: "Harbor Foods" } }],
};
const role = { id: "role", businessId: "shop", ...Object.fromEntries(["canReadPurchasing", "canReadCatalog", "canReadInventory", "canReadPeople"].map((name) => [name, true])) };
const session = { itemId: "user", data: { employees: [{ id: "me", status: "active", business: { id: "shop", status: "active" }, stores: [{ id: "here", businessId: "shop" }], role }] } };

async function open(query = {}, { tables = TABLES, fail = false } = {}) {
  const prisma = new Proxy({}, { get: (_, model) => ({
    findMany: async ({ where, take } = {}) => (tables[model] ?? []).filter((row) => matches(row, where)).slice(0, take),
    findFirst: async ({ where } = {}) => (tables[model] ?? []).find((row) => matches(row, where)) ?? null,
    findUnique: async () => null, count: async () => 0, aggregate: async () => ({ _sum: {}, _count: 0 }), groupBy: async () => [],
  }) });
  const actions = new Proxy({}, { get: () => () => assert.fail("a lookup must not run a purchasing action") });
  const { PurchasingPage } = loader({
    "features/dashboard/lib/keystoneClient": { keystoneClient: async (_query, { input }) => (fail
      ? { success: false, error: "Purchasing could not be loaded" }
      : { success: true, data: { conveniencePlatformProjection: await conveniencePlatformProjection(null, { input: { ...input, businessId: "shop", storeId: "here" } }, { prisma, session, sudo: () => ({ prisma }) }) } }) },
    "features/platform/actions": actions,
    "features/dashboard/components/PageContainer": { PageContainer: ({ children }) => h("main", null, children) },
    "features/platform/components/Workbench": { Workbench: ({ sections }) => sections.map((section) => h("section", { key: section.id }, section.content)) },
    "features/platform/components/RetainedForm": { RetainedForm: ({ children }) => h("div", null, children), useRestoredValue: () => undefined },
    "features/platform/components/PlatformSelect": { PlatformSelect: ({ name, options = [] }) => h("span", null, `${name}:${options.map((option) => option.label).join("|")};`) },
    "features/platform/components/PlatformDateTime": { PlatformDateTimeField: () => null, PlatformDateInput: () => null },
    "features/dashboard/components/Pagination": {}, "features/platform/components/PlatformFilterBar": {}, "features/platform/components/PlatformListShell": {},
    "next/link": { __esModule: true, default: ({ href, children }) => h("a", { href }, children) },
    "next/navigation": { usePathname: () => "/", useSearchParams: () => new URLSearchParams(), useRouter: () => ({}) },
  })("features/platform/purchasing/PurchasingPage.tsx");
  const html = renderToStaticMarkup(await PurchasingPage({ searchParams: Promise.resolve(query) }));
  const panels = Object.fromEntries([...html.matchAll(/<details([^>]*)>([\s\S]*?)<\/details>/g)].map(([, attributes, body]) => [body.includes("Create purchase order") ? "order" : "vendor", { open: /open/.test(attributes), body }]));
  const lookup = (panel, label) => panels[panel].body.split(`<section aria-label="${label}"`)[1].split("</section>")[0];
  return {
    html, panels,
    says: (panel, label) => /role="status"[^>]*>(?:<span[^>]*><\/span>)*([^<]+)</.exec(lookup(panel, label))?.[1] ?? "",
    typed: (panel, label) => /type="search"[^>]*value="([^"]*)"/.exec(lookup(panel, label))?.[1],
    alert: /role="alert"[^>]*>(?:<span[^>]*><\/span>)*([^<]+)</.exec(html)?.[1] ?? "",
  };
}
const SKU = "No vendor item with that SKU";
const ITEM = "No matching item";

test("a supplier SKU that is not found says so in both open panels and keeps what was typed", async () => {
  const page = await open({ vendorItemSearch: "ABC-999" });
  for (const panel of ["order", "vendor"]) {
    assert.equal(page.says(panel, "Vendor item"), SKU);
    assert.equal(page.typed(panel, "Vendor item"), "ABC-999");
    assert.equal(page.panels[panel].open, true, "the answer is on screen");
  }
  assert.equal(page.says("vendor", "Item"), "");
  assert.equal(page.alert, "");
});

test("an item that is not found says so where it was searched, and only that panel opens", async () => {
  const page = await open({ variantSearch: "zzz" });
  assert.equal(page.says("vendor", "Item"), ITEM);
  assert.equal(page.says("vendor", "Vendor item"), "");
  assert.deepEqual([page.panels.order.open, page.panels.vendor.open], [false, true]);
});

test("trying again with a SKU that exists clears the message and offers the match", async () => {
  assert.equal((await open({ vendorItemSearch: "nope" })).says("order", "Vendor item"), SKU);
  const page = await open({ vendorItemSearch: "cola", variantSearch: "COLA" });
  assert.equal(page.says("order", "Vendor item"), "");
  assert.equal(page.says("vendor", "Item"), "");
  assert.match(page.panels.order.body, /vendorItemId:COLA-24[^;|]*;/);
  assert.equal(page.panels.order.open, true);
});

test("a failed read shows its error and never claims there was no match", async () => {
  const page = await open({ vendorItemSearch: "ABC-999", variantSearch: "zzz" }, { fail: true });
  assert.equal(page.alert, "Purchasing could not be loaded");
  assert.ok(!page.html.includes(SKU) && !page.html.includes(ITEM));
});

test("a search the server cannot use shows why, not a missing match", async () => {
  const page = await open({ vendorItemSearch: "x" });
  assert.match(page.alert, /at least 2 characters/);
  assert.ok(!page.html.includes(SKU));
});

test("without a search nothing is reported missing, even when no vendor items or products exist", async () => {
  for (const tables of [TABLES, { ...TABLES, vendorItem: [], productVariant: [] }]) for (const query of [{}, { vendorItemSearch: "", variantSearch: "  " }]) {
    const page = await open(query, { tables });
    assert.ok(!page.html.includes(SKU) && !page.html.includes(ITEM));
    assert.deepEqual([page.panels.order.open, page.panels.vendor.open], [false, false]);
  }
});

test("the vendor and PO lookups keep their messages, now with their panel open", async () => {
  const page = await open({ vendorSearch: "nobody", purchaseOrderSearch: "PO-404" });
  assert.equal(page.says("order", "Vendor"), "No matching vendor");
  assert.equal(page.says("order", "PO number"), "No purchase order with that number");
  assert.deepEqual([page.panels.order.open, page.panels.vendor.open], [true, true]);
});
