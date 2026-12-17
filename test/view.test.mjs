import { test } from 'node:test';
import assert from 'node:assert/strict';
import { viewEdges, layout, related } from '../lib/reactive/view.js';

const cell = (id, defines, uses, more = {}) =>
  ({ id, defines, uses, imports: [], instances: false, effectful: false, handles: [], ...more });

// counter <- Ref.new 0 / tick = Ref.modify_ (_ + 1) counter / tick / Ref.read counter / 1 + 2
const cells = [
  cell('a', ['counter'], [], { effectful: true, handles: ['counter'] }),
  cell('b', ['tick'], ['counter']),
  cell('c', [], ['tick'], { effectful: true }),
  cell('d', [], ['counter'], { effectful: true }),
  cell('e', [], []),
];
const edges = viewEdges(cells);
const pairs = kind => edges.filter(e => e.kind === kind).map(e => `${e.from}>${e.to}:${e.names.join(',')}`).sort();

test('name edges go from definitions to uses', () => {
  assert.deepEqual(pairs('name'), ['a>b:counter', 'a>d:counter', 'b>c:tick']);
});

test('effect edges link effectful cells that touch the same handle, also through definitions', () => {
  // c touches counter through tick; d uses counter; a defines it (its name edge says enough)
  assert.deepEqual(pairs('effect'), ['c>d:counter']);
});

test('a pure cell using a handle gets no effect edge', () => {
  const e = viewEdges([cells[0], cell('p', ['n'], ['counter']), cell('q', [], ['counter'], { effectful: true })]);
  assert.deepEqual(e.filter(x => x.kind === 'effect'), []);
});

test('the closest definition above a use wins', () => {
  const e = viewEdges([cell('x1', ['x'], []), cell('x2', ['x'], []), cell('u', [], ['x'])]);
  assert.deepEqual(e.map(x => `${x.from}>${x.to}`), ['x2>u']);
});

test('layout: rows by dependencies above; unconnected cells form groups one below the other', () => {
  const rows = layout(cells, edges).map(n => `${n.id}:${n.layer}.${n.column}`);
  assert.deepEqual(rows, ['a:0.0', 'b:1.0', 'c:2.0', 'd:3.0', 'e:4.0']);
  // two cells using the same definition share a row
  const fan = [cell('x', ['x'], []), cell('u', [], ['x']), cell('w', [], ['x'])];
  assert.deepEqual(layout(fan, viewEdges(fan)).map(n => `${n.id}:${n.layer}.${n.column}`), ['x:0.0', 'u:1.0', 'w:1.1']);
});

test('related: upstream and downstream over name and effect edges', () => {
  const { up, down } = related('c', edges);
  assert.deepEqual([...up].sort(), ['a', 'b']);
  assert.deepEqual([...down].sort(), ['d']);
});
