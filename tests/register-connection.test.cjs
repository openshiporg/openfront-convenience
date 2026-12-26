// Register when the connection drops: the real FastCheckoutStation with in-memory hooks and server calls.
// A rejection that escapes a transition is what replaces the dashboard with its error page. No DOM, network or database.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const root = path.join(__dirname, "..");
const { outputText } = ts.transpileModule(fs.readFileSync(path.join(root, "features/platform/pos/FastCheckoutStation.tsx"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
});
const nodes = (node) => (Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : []);
const text = (node) => (Array.isArray(node) ? node.map(text).join("") : node?.props ? text(node.props.children) : ["string", "number"].includes(typeof node) ? String(node) : "");
const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

const basket = (over) => ({
  id: "b1", reference: "CART-1", status: "open", totalCents: 500, lineCount: 1, linesLoaded: true, minimumAge: null,
  lines: [{ id: "l1", title: "Coffee", quantity: "1", unitOfMeasure: "each", unitPriceCents: 500, discountCents: 0, taxCents: 0, totalCents: 500 }],
  ...over,
});
const loaded = (over) => ({ ok: true, message: "", cart: basket(over) });
const empty = loaded({ id: "b2", reference: "CART-2", lineCount: 0, lines: [], totalCents: 0 });
const lost = () => { throw new TypeError("Failed to fetch"); };
const outcome = (state, id = null) => ({ state, retryable: state === "not_found", id, status: null, reference: null });

async function register(server) {
  const slots = [], calls = [], stored = new Map();
  let index = 0, dirty = false, running = 0, crashed = null, effects = [];
  const slot = (make) => (slots[index++] ??= make());
  const same = (a, b) => a && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const react = {
    useRef: (current) => slot(() => ({ current })),
    useMemo: (make) => make(),
    useState: (initial) => {
      const own = slot(() => ({ value: typeof initial === "function" ? initial() : initial }));
      return [own.value, (next) => { own.value = typeof next === "function" ? next(own.value) : next; dirty = true; }];
    },
    useEffect: (run, deps) => {
      const own = slot(() => ({}));
      if (!same(own.deps, deps)) effects.push(() => { own.stop?.(); own.stop = run(); });
      own.deps = deps;
    },
    useTransition: () => [running > 0, (work) => { running++; work().catch((error) => { crashed = error; }).finally(() => { running--; dirty = true; }); }],
  };
  const answer = (name) => async (input) => { calls.push([name, input]); return server.now(name, input); };
  const ports = {
    react,
    "react/jsx-runtime": require("react/jsx-runtime"),
    "../components/cv-ui": { Dot: () => null },
    "../lib/labels": { quantityText: String, shortRef: (value) => value },
    "../components/PlatformSelect": { PlatformSelect: "select" },
    "./fast-pos-actions": new Proxy({}, { get: (_, name) => answer(name) }),
  };
  const out = {};
  const storage = { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: (key) => stored.delete(key) };
  Function("exports", "require", "window", "requestAnimationFrame", "cancelAnimationFrame", outputText)(
    out, (id) => { assert.ok(id in ports, id); return ports[id]; }, { localStorage: storage, confirm: () => true }, () => 0, () => {},
  );
  // Stable, as server props are between refreshes.
  const props = {
    businessId: "business", storeId: "store", currencyCode: "USD", selfEmployeeId: "me", variants: [],
    carts: [{ id: "b1", label: "CART-1" }], registerSessions: [{ id: "till", label: "Till" }], employees: [{ id: "me", label: "Me" }],
  };
  let tree;
  const render = async () => {
    for (let pass = 0; pass < 30; pass++) {
      index = 0; dirty = false; effects = [];
      tree = out.FastCheckoutStation(props);
      effects.forEach((run) => run());
      await settle();
      assert.equal(crashed, null, `the register was replaced by the error page: ${crashed}`);
      if (!dirty) return;
    }
    assert.fail("render did not settle");
  };
  await render();
  const button = (label) => nodes(tree).find((node) => node.type === "button" && text(node) === label);
  return {
    text: () => text(tree), button,
    press: async (label) => { assert.ok(button(label), `no "${label}" button`); assert.ok(!button(label).props.disabled, `"${label}" is off`); button(label).props.onClick(); await render(); },
    type: async (placeholder, value) => { nodes(tree).find((node) => node.props.placeholder === placeholder).props.onChange({ target: { value } }); await render(); },
    scan: async (code) => {
      nodes(tree).find((node) => node.props.placeholder === "Scan, then Enter").props.onChange({ target: { value: code } });
      await render();
      nodes(tree).find((node) => node.type === "form").props.onSubmit({ preventDefault() {} });
      await render();
    },
    sent: (name) => calls.filter((call) => call[0] === name).map((call) => call[1]),
  };
}

for (const [name, method, pay] of [
  ["cash", undefined, (ui) => ui.press("Exact cash")],
  ["card", "card", async (ui) => { await ui.press("Card"); await ui.press("Card approved"); }],
]) test(`${name}: a sale whose answer is lost is kept on screen and found by its own key, never charged again`, async () => {
  const server = { now: () => loaded() };
  const ui = await register(server);
  server.now = lost;
  await pay(ui);
  assert.match(ui.text(), /Action awaiting confirmation/);
  await ui.press("Check result");
  assert.match(ui.text(), /Action awaiting confirmation/);
  server.now = (call) => (call === "fastReadPosOperationOutcome" ? outcome("succeeded", "sale") : empty);
  await ui.press("Check result");
  assert.match(ui.text(), /Open receipt/);
  const sales = ui.sent("fastCompleteExactCash");
  assert.equal(sales.length, 1);
  assert.equal(sales[0].method, method);
  for (const check of ui.sent("fastReadPosOperationOutcome").slice(0, 3)) assert.equal(check.idempotencyKey, sales[0].idempotencyKey);
});

test("a basket that cannot be loaded turns payment off and can be refreshed", async () => {
  const server = { now: lost };
  const ui = await register(server);
  assert.match(ui.text(), /Item list unavailable\. Payment is off/);
  assert.equal(ui.button("Exact cash").props.disabled, true);
  server.now = () => loaded();
  await ui.press("Refresh items");
  assert.match(ui.text(), /Coffee/);
  assert.equal(ui.button("Exact cash").props.disabled, false);
});

test("an item that was added but not read back never leaves the old total payable", async () => {
  const server = { now: () => loaded() };
  const ui = await register(server);
  server.now = (call) => (call === "fastReadPosOperationOutcome" ? outcome("succeeded", "l2") : lost());
  await ui.scan("0001");
  assert.equal(ui.button("Exact cash").props.disabled, true);
  assert.equal(ui.button("Card").props.disabled, true);
  server.now = () => loaded({ lineCount: 2, totalCents: 900 });
  await ui.press("Refresh items");
  assert.match(ui.text(), /Total\$9\.00/);
  assert.equal(ui.sent("fastAddPosLine").length, 1);
});

test("a new basket that was started but not read back is the one refreshed", async () => {
  const server = { now: () => loaded() };
  const ui = await register(server);
  server.now = (call) => (call === "fastReadPosOperationOutcome" ? outcome("succeeded", "b2") : lost());
  await ui.press("New basket");
  server.now = () => empty;
  await ui.press("Refresh items");
  assert.equal(ui.sent("fastLoadPosCart").at(-1).cartId, "b2");
  assert.match(ui.text(), /CART-2/);
});

test("lost ID check and cancel replies can be tried again, and a basket already cancelled is let go", async () => {
  const server = { now: () => loaded({ minimumAge: 21 }) };
  const ui = await register(server);
  await ui.type("MM/DD/YYYY", "01/01/2020");
  server.now = lost;
  await ui.press("ID checked");
  assert.match(ui.text(), /ID check was not confirmed/);
  assert.equal(ui.button("Exact cash").props.disabled, true);
  server.now = () => ({ ok: true, passed: false, message: "Under 21. Do not sell." });
  await ui.press("ID checked");
  server.now = lost;
  await ui.press("Cancel this basket");
  assert.match(ui.text(), /Cancel was not confirmed/);
  server.now = (call) => (call === "fastCancelBasket" ? { ok: false, message: "Refused" } : call === "fastLoadPosCart" ? loaded({ status: "voided" }) : empty);
  await ui.press("Cancel this basket");
  assert.equal(ui.button("Cancel this basket"), undefined);
  assert.equal(ui.sent("fastCreatePosCart").length, 1);
});

test("a normal sale and a plain refusal are unchanged", async () => {
  const server = { now: () => loaded() };
  const ui = await register(server);
  server.now = (call) => (call === "fastReadPosOperationOutcome" ? outcome("not_found") : { ok: false, message: "Basket total changed.", cart: null });
  await ui.press("Exact cash");
  assert.match(ui.text(), /Basket total changed/);
  assert.doesNotMatch(ui.text(), /awaiting confirmation/);
  await ui.type("$5.00", "10");
  server.now = (call) => (call === "fastCompleteExactCash" ? { ok: true, message: "Sale completed", cart: null, saleId: "sale" } : empty);
  await ui.press("Take cash");
  assert.match(ui.text(), /Change due\$5\.00.*Open receipt/);
  assert.equal(ui.sent("fastCompleteExactCash").at(-1).tenderedCents, 1000);
});
