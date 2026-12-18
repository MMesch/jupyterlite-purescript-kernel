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
  assert.match(d, /class Notebook_functions\["Notebook"\] \{\n {6}<<functions>>\n {6}discount :: Number\n {6}checkout :: Cart → Order/);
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
