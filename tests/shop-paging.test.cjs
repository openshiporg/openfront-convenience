// Run from repo root: node --test tests/shop-paging.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const ts = require('typescript');
const fileName = 'features/storefront/screens/ShopPages.tsx';
const { outputText, diagnostics } = ts.transpileModule(require('node:fs').readFileSync(fileName, 'utf8'), {
  fileName, reportDiagnostics: true,
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
});
assert.deepEqual(diagnostics, []);

// Exercise the public page, capturing the catalog query and its navigation only.
async function browse(search, total = 97) {
  const queries = [], nodes = [], redirected = {};
  const modules = {
    'react/jsx-runtime': require('react/jsx-runtime'), 'next/link': { default: 'a' },
    'next/navigation': { redirect(url) { redirected.url = url; throw redirected; } },
    '../lib/data': {
      catalog: async filters => {
        queries.push(filters);
        if (total === null) return null;
        const page = Math.min(10000, filters.page);
        return { total, page, pageSize: 48, categories: [], products: (page - 1) * 48 < total ? [{ id: 'item' }] : [] };
      },
      openBasket: async () => null, lastWebOrder: async () => null,
    },
    '../lib/public-storefront': { getPublicStorefrontProjection: async () => ({ categories: [] }) },
    '../components/ProductRow': { ProductRow: 'li', categoryHref: category => `/shop?${new URLSearchParams({ category })}` },
    '../components/Aside': { CategoryRail: 'aside', SidePanel: 'aside' },
    '../components/Reorder': { ReorderBanner: 'aside' }, '../components/ShopShell': { ShopShell: 'main' },
    'lucide-react': { ArrowLeft: 'i', ArrowRight: 'i' },
  };
  const exports = {};
  Function('exports', 'require', outputText)(exports, id => modules[id] ?? {});
  function visit(node) {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node?.props) return;
    nodes.push(node.props); visit(node.props.children);
  }
  try { visit(await exports.ShopPage({ searchParams: Promise.resolve(search) })); }
  catch (error) { if (error !== redirected) throw error; }
  assert.equal(queries.length, 1);
  return { query: queries[0], redirect: redirected.url, link: label => nodes.find(n => n['aria-label'] === label)?.href,
    status: nodes.find(n => n.role === 'status')?.children };
}

test('stale bookmark recovers to the last page without losing the search or category', async () => {
  const result = await browse({ q: 'tea & café', category: 'A+B', page: '9' }, 49);
  assert.equal(result.redirect, '/shop?q=tea+%26+caf%C3%A9&category=A%2BB&page=2');
  const recovered = await browse(Object.fromEntries(new URL(result.redirect, 'https://example.org').searchParams), 49);
  assert.equal(recovered.redirect, undefined);
  assert.equal(recovered.link('Previous page'), '/shop?q=tea+%26+caf%C3%A9&category=A%2BB');
  assert.equal(recovered.link('Next page'), undefined);
});
test('a single remaining page omits page one and retains the arrival notice', async () => {
  assert.equal((await browse({ page: '2', from: 'basket' }, 48)).redirect, '/shop?from=basket');
});
test('zero results recover once and keep the original term', async () => {
  assert.equal((await browse({ q: 'tea', page: '2' }, 0)).redirect, '/shop?q=tea');
  assert.equal((await browse({ q: 'tea' }, 0)).redirect, undefined);
});
test('failed reads are not mistaken for a smaller catalog', async () => {
  const view = await browse({ page: '8' }, null);
  assert.equal(view.redirect, undefined); assert.ok(view.status.includes('Products could not be loaded'));
});
test('huge pages cannot overflow the GraphQL Int or offer an unreachable next page', async () => {
  for (const page of ['10001', '2147483648', '9'.repeat(400)]) {
    const view = await browse({ page }, 480001);
    assert.equal(view.query.page, 10000); assert.equal(view.link('Next page'), undefined);
    assert.equal(view.link('Previous page'), '/shop?page=9999');
  }
});
test('partial numbers do not navigate to unrelated pages', async () => {
  for (const page of ['2x', '3.5', '2e4', '-2', '0', '']) assert.equal((await browse({ page })).query.page, 1);
});
test('repeated filters resolve to single strings for both query and navigation', async () => {
  const view = await browse({ q: [' coffee ', 'tea'], category: [' Pantry ', 'Milk'], page: ['2', '3'] });
  assert.deepEqual(view.query, { search: 'coffee', category: 'Pantry', page: 2 });
  assert.equal(view.link('Previous page'), '/shop?q=coffee&category=Pantry');
  assert.equal(view.link('Next page'), '/shop?q=coffee&category=Pantry&page=3');
});
test('whitespace-only filters do not persist in page links', async () => {
  const view = await browse({ q: '  ', category: '  ' });
  assert.equal(view.link('Next page'), '/shop?page=2'); assert.equal(view.link('Previous page'), undefined);
});
