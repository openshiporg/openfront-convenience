// Run from the repository root: node --test tests/pickup-transition.test.cjs
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const jsx = require('react/jsx-runtime');
const { groupPickupSlots } = require('tsx/cjs/api').require('../features/storefront/lib/pickup-slots.ts', __filename);

// Invoke the real picker tab handlers, rerender, and inspect both the selected
// radio and the ISO passed downstream. No browser, network or payment calls.
const path = 'features/storefront/components/PickupTimePicker.tsx';
const compiled = ts.transpileModule(fs.readFileSync(path, 'utf8'), {
  fileName: path,
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

function picker(groups, saved) {
  const state = [];
  let index = 0;
  function useState(initial) {
    const key = index++;
    if (!(key in state)) state[key] = initial;
    return [state[key], value => { state[key] = value; }];
  }
  const payment = () => null;
  const modules = {
    react: { useState }, 'react/jsx-runtime': jsx, 'next/navigation': { useRouter: () => ({}) },
    'lucide-react': { Clock: () => null }, './PickupPayment': { PickupPayment: payment },
  };
  const exports = {};
  vm.runInNewContext(compiled, { exports, require(name) { assert.ok(Object.hasOwn(modules, name)); return modules[name]; } });
  function render() {
    index = 0;
    const nodes = [];
    function visit(node) {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node?.props) return;
      nodes.push(node);
      visit(node.props.children);
    }
    visit(exports.CheckoutPickup({ times: { openNow: false, leadMinutes: 0, timeZoneName: 'Eastern Time', groups }, saved }));
    return nodes;
  }
  return day => {
    const tab = render().find(n => n.props.role === 'tab' && n.props.children === groups[day].label);
    tab.props.onClick();
    const nodes = render();
    const iso = nodes.find(n => n.type === payment).props.scheduledFor;
    const selected = nodes.filter(n => n.props.role === 'radio' && n.props['aria-checked']);
    assert.deepEqual(selected.map(n => n.key), [iso]);
    assert.ok(groups[day].slots.some(s => s.value === iso));
    return iso;
  };
}

const iso = text => new Date('2026-' + text + ':00Z').toISOString();
const zone = 'America/New_York';
const sat = iso('10-31T05:30'), early = iso('11-01T05:30'), late = iso('11-01T06:30');
const mon = iso('11-02T06:30'), tue = iso('11-03T06:30');
function days() {
  const times = [iso('10-31T04:00'), sat, iso('11-01T04:00'), early, late, iso('11-02T05:00'), mon, iso('11-03T05:00'), tue];
  return groupPickupSlots(times.map(t => new Date(t)), zone, new Date('2026-10-30T15:00Z'));
}

for (const [name, from, day, expected] of [
  ['first fold to Monday', early, 2, mon], ['second fold to Monday', late, 2, mon],
  ['Monday prefers second fold', mon, 1, late], ['Saturday prefers first fold', sat, 1, early],
  ['same day retains first fold', early, 1, early], ['same day retains second fold', late, 1, late],
  ['normal days preserve time', mon, 3, tue],
]) test(name, () => assert.equal(picker(days(), from)(day), expected));

test('round trip through Monday ignores display text and keeps the matching offset', () => {
  const groups = days();
  for (const group of groups) for (const slot of group.slots) slot.label = 'localized';
  const select = picker(groups, late);
  assert.equal(select(2), mon);
  assert.equal(select(1), late);
});

test('only the other offset is offered: choose its matching clock, not midnight', () => {
  const groups = days();
  groups[1].slots = groups[1].slots.filter(s => s.value !== late);
  assert.equal(picker(groups, mon)(1), early);
});

test('no matching clock retains the existing first-offered fallback', () => {
  const groups = days();
  groups[2].slots = groups[2].slots.slice(0, 1);
  assert.equal(picker(groups, late)(2), iso('11-02T05:00'));
});
