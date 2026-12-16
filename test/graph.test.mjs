import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DependencyGraph } from '../lib/reactive/graph.js';

const cell = (defines, uses, more = {}) =>
  ({ defines, uses, imports: [], instances: false, effectful: false, ...more });

// the radius / area example
function example() {
  const g = new DependencyGraph();
  g.set('imp', cell([], [], { imports: ['Prelude'] }));
  g.set('radius', cell(['radius'], ['Number']));
  g.set('area', cell(['area'], ['*', 'Number', 'radius']));
  g.set('double', cell([], ['*', 'area']));
  g.set('log', cell([], ['<>', 'area', 'log', 'show'], { imports: ['Effect.Console'], effectful: true }));
  g.set('unrelated', cell(['other'], ['Int']));
  return g;
}

test('a change reaches all dependents, in dependency order', () => {
  const g = example();
  assert.deepEqual(g.affected('radius', ['radius']), ['area', 'double', 'log']);
  assert.deepEqual(g.affected('area', ['area']), ['double', 'log']);
  assert.deepEqual(g.affected('double', []), []);
});

test('order follows dependencies, not execution order', () => {
  const g = new DependencyGraph();
  g.set('c', cell([], ['b']));
  g.set('b', cell(['b'], ['a']));
  g.set('a', cell(['a'], []));
  assert.deepEqual(g.affected('a', ['a']), ['b', 'c']);
});

test('a name may be defined by one cell only', () => {
  const g = example();
  assert.deepEqual(g.conflicts('new', ['radius', 'fresh']), [{ name: 'radius', cell: 'radius' }]);
  assert.deepEqual(g.conflicts('radius', ['radius']), []);  // re-running the same cell is fine
});

test('cycles between cells are detected', () => {
  const g = new DependencyGraph();
  g.set('a', cell(['a'], ['b']));
  assert.deepEqual(g.cycle('b', cell(['b'], ['a'])), ['a']);
  assert.deepEqual(g.cycle('b', cell(['b'], [])), []);
  // a recursive definition inside one cell is not a cycle between cells
  assert.deepEqual(g.cycle('c', cell(['c'], [])), []);
});

test('imports and instances affect everything that is not upstream', () => {
  const g = new DependencyGraph();
  g.set('shape', cell(['Shape', 'Circle'], []));
  g.set('inst', cell(['showShape'], ['Shape', 'Show'], { instances: true }));
  g.set('use', cell([], ['Circle']));
  g.set('other', cell(['x'], []));
  // the instance's own input (shape) is not affected, everything else is; no false cycle
  assert.deepEqual(g.affected('inst', ['showShape'], true), ['use', 'other']);
  assert.deepEqual(g.cycle('inst', cell(['showShape'], ['Shape', 'Show'], { instances: true })), []);
});

test('removing a cell returns its names; dependents are affected by them', () => {
  const g = example();
  const names = g.remove('area');
  assert.deepEqual(names, ['area']);
  assert.deepEqual(g.affected('area', names), ['double', 'log']);
  assert.equal(g.has('area'), false);
});

test('a redefinition affects users of both the old and the new names', () => {
  const g = example();
  const before = g.set('radius', cell(['r'], []));
  assert.deepEqual(before, ['radius']);
  assert.deepEqual(g.affected('radius', [...before, 'r']), ['area', 'double', 'log']);
});

test('re-running a cell with unchanged imports affects only its name users', () => {
  const g = example();
  assert.deepEqual(g.affected('log', [], false), []);
  assert.deepEqual(g.affected('imp', [], true), ['radius', 'area', 'double', 'log', 'unrelated']);
});
