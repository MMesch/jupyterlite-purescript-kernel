import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classDiagram, moduleGraph } from '../lib/model.js';

// the REPL core's answer for a module Shop (types, a class Storage, total :: Cart -> Number) and
// notebook cells (data Color, instance Show Color, discount, checkout :: Cart -> Order)
const model = JSON.parse(readFileSync(new URL('./model.fixture.json', import.meta.url), 'utf8'));

test('class diagram: types, classes and functions per module', () => {
  const d = classDiagram(model);
  assert.match(d, /^classDiagram\n/);
  assert.match(d, /namespace Shop \{/);
  assert.match(d, /class Shop_Order\["Order"\] \{\n {6}<<data>>\n {6}Placed OrderId Cart\n {6}Cancelled OrderId/);
  assert.match(d, /class Shop_Item\["Item"\] \{\n {6}<<synonym>>\n {6}name :: String\n {6}price :: Number\n {4}\}/);  // a record: one line per field
  assert.match(d, /class Shop_Storage\["Storage m"\] \{\n {6}<<interface>>\n {6}save :: Order → m Unit/);
  const functions = d.match(/class Notebook_functions\["Notebook"\] \{\n {6}<<functions>>\n([^}]*)\}/)?.[1] ?? '';
  for (const f of ['discount :: Number', 'checkout :: Cart → Order', 'orderTotal :: Order → Number', 'persist :: forall m. Storage m ⇒ Order → m Unit']) {
    assert.ok(functions.includes(f), f);
  }
  assert.equal((functions.match(/discount ::/g) ?? []).length, 1);  // redefined: only the latest
  assert.match(d, /class Notebook_Color\["Color"\] \{\n {6}<<data>>\n {6}Red\n {6}Green\n {6}instance Show/);
});

test('class diagram: references between the model\'s types', () => {
  const d = classDiagram(model);
  assert.match(d, /Shop_Order --> Shop_OrderId/);
  assert.match(d, /Shop_Order --> Shop_Cart/);
  assert.match(d, /Shop_Cart --> Shop_Item/);
  assert.match(d, /Shop_Storage \.\.> Shop_Order/);
  assert.match(d, /Notebook_functions \.\.> Shop_Cart/);   // unqualified Cart, resolved in Shop
  assert.doesNotMatch(d, /Data_Maybe/);                   // only the model's own types
});

test('only some modules', () => {
  const d = classDiagram(model, ['Notebook']);
  assert.doesNotMatch(d, /namespace Shop/);
  assert.match(d, /Notebook_functions \.\.> Shop_Cart/);   // references to other modules stay
});

test('module graph: imports, other modules in grey', () => {
  const g = moduleGraph(model);
  assert.match(g, /^flowchart LR\n/);
  assert.match(g, /Notebook --> Shop/);
  assert.match(g, /Shop --> Data_Maybe/);
  assert.match(g, /Data_Maybe\["Data.Maybe"\]:::other/);
});

import { callGraph } from '../lib/model.js';
// CoreFn of Shop and the notebook's cell modules (orderTotal uses total and discount, report uses
// orderTotal and checkout, persist uses the class method save; discount is defined twice)
const corefns = JSON.parse(readFileSync(new URL('./model.corefn.fixture.json', import.meta.url), 'utf8'));

test('call graph: top-level functions and what they call', () => {
  const g = callGraph(model, corefns);
  assert.match(g, /^flowchart LR\n/);
  for (const e of ['Notebook_report --> Notebook_orderTotal', 'Notebook_report --> Notebook_checkout',
    'Notebook_orderTotal --> Shop_total', 'Notebook_orderTotal --> Notebook_discount', 'Notebook_persist --> Shop_save']) {
    assert.ok(g.includes(e), e);
  }
  assert.match(g, /Shop_save\["save"\]:::member/);           // a class method
  assert.doesNotMatch(g, /Placed|OrderId|showColor|\$/);      // no constructors, instances, internals
  assert.equal((g.match(/Notebook_discount\[/g) ?? []).length, 1);  // the latest definition only
});

test('call graph from a root: only what it reaches', () => {
  const g = callGraph(model, corefns, 'report');
  assert.ok(g.includes('Notebook_orderTotal --> Shop_total'));
  assert.doesNotMatch(g, /persist|save/);
  assert.throws(() => callGraph(model, corefns, 'nope'), /no function nope/);
});

test('call graph: no bindings the compiler made (common subexpressions, no source span)', () => {
  const span = start => ({ sourceSpan: { start, end: start } });
  const shop = corefns.Shop;
  const withFloat = {
    ...corefns,
    Shop: { ...shop, decls: [...shop.decls, { identifier: 'eq1', annotation: span([0, 0]), expression: { type: 'Var', value: { moduleName: ['Shop'], identifier: 'total' } } }] },
  };
  const g = callGraph(model, withFloat);
  assert.doesNotMatch(g, /eq1/);
  assert.ok(g.includes('Shop_total['));
});
