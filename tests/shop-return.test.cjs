const test = require('node:test');
const assert = require('node:assert/strict');
const ts = require('typescript');
const product = { id: 'tea', title: 'Tea', category: 'Cold & hot', variants: ['S', 'L'].map(title => ({ title, id: title, priceCents: 125 })) };
const modules = {
  'react/jsx-runtime': require('react/jsx-runtime'), 'next/link': { default: 'a' },
  '../lib/data': {
    catalog: async () => ({ products: [product], total: 144, pageSize: 48, categories: [], onlinePickup: true }),
    openBasket: async () => null, lastWebOrder: async () => null,
  },
  '../lib/public-storefront': { getPublicStorefrontProjection: async () => ({ categories: [] }) },
};
function load(path) {
  const fileName = `features/storefront/${path}.tsx`;
  const { outputText, diagnostics } = ts.transpileModule(require('node:fs').readFileSync(fileName, 'utf8'), {
    fileName, reportDiagnostics: true,
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  assert.deepEqual(diagnostics, []);
  const out = {};
  Function('exports', 'require', outputText)(out, id => modules[id] || {});
  return out;
}
const row = modules['../components/ProductRow'] = load('components/ProductRow');
const { ShopPage, ProductPage } = load('screens/ShopPages');
function find(node, type) {
  if (Array.isArray(node)) return node.flatMap(child => find(child, type));
  if (!node?.props) return [];
  return node.type === type ? [node.props] : find(node.props.children, type);
}
async function back(search) {
  const detail = await ProductPage({ params: Promise.resolve({ productId: product.id }), searchParams: Promise.resolve(search) });
  return find(detail, 'a').find(link => link.className === 'sf-back');
}
for (const [search, expected] of [
  [{ q: 'tea & café #1+' }, '/shop?q=tea+%26+caf%C3%A9+%231%2B'],
  [{ q: 'tea', page: '1' }, '/shop?q=tea'],
  [{ category: product.category, page: '1' }, '/shop?category=Cold+%26+hot'],
  [{ q: 'tea', category: product.category, page: '1' }, '/shop?q=tea&category=Cold+%26+hot'],
  [{ page: '3' }, '/shop?page=3'],
  [{ category: product.category, page: '2' }, '/shop?category=Cold+%26+hot&page=2'],
  [{ q: ['tea', 'ignored'], category: product.category, page: '2', from: 'basket', token: 'private' }, '/shop?q=tea&category=Cold+%26+hot&page=2'],
]) {
  test(`photo, title and size links return to ${expected}`, async () => {
    const shop = await ShopPage({ searchParams: Promise.resolve(search) });
    const [props] = find(shop, row.ProductRow);
    const links = find(row.ProductRow(props), 'a');
    assert.equal(links.length, 3);
    for (const link of links) {
      const url = new URL(link.href, 'https://example.org');
      assert.equal(url.pathname, '/shop/tea');
      assert.ok(!url.searchParams.has('from') && !url.searchParams.has('token'));
      assert.equal((await back(Object.fromEntries(url.searchParams))).href, expected);
    }
  });
}
test('detail accepts the page ceiling and ignores invalid or first-page numbers', async () => {
  assert.equal((await back({ page: '10000' })).href, '/shop?page=10000');
  for (const page of ['1', '0', 'd', '2a', '2.5', '-3', '10001']) {
    assert.equal((await back({ q: 'tea', page })).href, '/shop?q=tea');
  }
});
test('direct links keep the category fallback', async () => {
  assert.equal((await back()).href, '/shop?category=Cold+%26+hot');
});
test('unrelated parameters cannot set a return path', async () => {
  assert.equal((await back({ returnTo: '//other.example', from: 'checkout' })).href, '/shop?category=Cold+%26+hot');
});
test('rows outside shop retain clean product destinations', () => {
  assert.deepEqual(find(row.ProductRow({ product, lines: [] }), 'a').map(link => link.href), ['/shop/tea', '/shop/tea']);
});
