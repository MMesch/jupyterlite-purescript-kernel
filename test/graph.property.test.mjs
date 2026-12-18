// Property tests of the dependency graphs (reactive mode: src/reactive/graph.ts; dependency view:
// src/reactive/view.ts) on random notebooks: cells that define names and use names of earlier
// cells (so the graph has no cycles), some of them effectful, some defining handles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import { DependencyGraph } from '../lib/reactive/graph.js';
import { viewEdges, layout, related } from '../lib/reactive/view.js';

const runs = Number(process.env.PROPERTY_RUNS ?? 200);

/** A notebook: cell i defines v<i>_0.. and uses names defined by cells before it. */
const notebook = fc.integer({ min: 1, max: 12 }).chain(n =>
  fc.tuple(...Array.from({ length: n }, (_, i) => fc.record({
    names: fc.integer({ min: 1, max: 2 }),
    uses: fc.array(fc.nat(), { maxLength: 4 }),
    effectful: fc.boolean(),
    handle: fc.boolean(),
  }))).map(specs => {
    const cells = [];
    specs.forEach((s, i) => {
      const defines = Array.from({ length: s.names }, (_, k) => `v${i}_${k}`);
      const earlier = cells.flatMap(c => c.defines);
      const uses = earlier.length ? [...new Set(s.uses.map(u => earlier[u % earlier.length]))] : [];
      cells.push({ id: `c${i}`, defines, uses, imports: [], instances: false, effectful: s.effectful,
        handles: s.handle ? [defines[0]] : [] });
    });
    return cells;
  }));

const definer = cells => {
  const m = new Map();
  for (const c of cells) for (const n of c.defines) m.set(n, c.id);
  return m;
};

/** Cells that (transitively) use names of `id`. */
function dependents(cells, id) {
  const of = definer(cells);
  const found = new Set();
  const queue = [id];
  while (queue.length) {
    const at = queue.shift();
    for (const c of cells) {
      if (c.id !== id && !found.has(c.id) && c.uses.some(u => of.get(u) === at)) {
        found.add(c.id);
        queue.push(c.id);
      }
    }
  }
  return found;
}

function graphOf(cells, order) {
  const g = new DependencyGraph();
  for (const i of order) g.set(cells[i].id, cells[i]);
  return g;
}

const withOrder = notebook.chain(cells =>
  fc.tuple(fc.constant(cells), fc.shuffledSubarray([...cells.keys()], { minLength: cells.length }), fc.nat()));

test('affected: exactly the transitive dependents, in dependency order, never the cell itself', async () => {
  await fc.assert(fc.property(withOrder, ([cells, order, pick]) => {
    const g = graphOf(cells, order);  // cells run in any order
    const c = cells[pick % cells.length];
    const result = g.affected(c.id, c.defines);
    assert.ok(!result.includes(c.id));
    assert.deepEqual(new Set(result), dependents(cells, c.id));
    const at = new Map(result.map((id, i) => [id, i]));
    const of = definer(cells);
    for (const u of cells) {
      for (const name of u.uses) {
        const d = of.get(name);
        if (at.has(d) && at.has(u.id)) assert.ok(at.get(d) < at.get(u.id), `${d} before ${u.id}`);
      }
    }
  }), { numRuns: runs });
});

test('cycle: using a name of a dependent closes a cycle, names of earlier cells never do', async () => {
  await fc.assert(fc.property(notebook, fc.nat(), fc.nat(), (cells, pick, other) => {
    const g = graphOf(cells, [...cells.keys()]);
    const i = pick % cells.length;
    const c = cells[i];
    const down = [...dependents(cells, c.id)];
    if (down.length) {
      const d = cells.find(x => x.id === down[other % down.length]);
      assert.ok(g.cycle(c.id, { ...c, uses: [...c.uses, d.defines[0]] }).length > 0);
    }
    const earlier = cells.slice(0, i).flatMap(x => x.defines);
    assert.deepEqual(g.cycle(c.id, { ...c, uses: earlier }), []);
  }), { numRuns: runs });
});

test('remove: a removed cell is gone and never affected', async () => {
  await fc.assert(fc.property(notebook, fc.nat(), (cells, pick) => {
    const g = graphOf(cells, [...cells.keys()]);
    const gone = cells[pick % cells.length];
    assert.deepEqual(g.remove(gone.id), gone.defines);
    assert.equal(g.has(gone.id), false);
    for (const c of cells) if (c.id !== gone.id) assert.ok(!g.affected(c.id, c.defines, true).includes(gone.id));
  }), { numRuns: runs });
});

test('view: every name edge is a definition used later, and every use has exactly one edge', async () => {
  await fc.assert(fc.property(notebook, cells => {
    const edges = viewEdges(cells);
    const byId = new Map(cells.map(c => [c.id, c]));
    for (const e of edges.filter(e => e.kind === 'name')) {
      for (const n of e.names) {
        assert.ok(byId.get(e.from).defines.includes(n) && byId.get(e.to).uses.includes(n));
      }
    }
    for (const u of cells) {
      for (const n of u.uses) {
        const into = edges.filter(e => e.kind === 'name' && e.to === u.id && e.names.includes(n));
        assert.equal(into.length, 1, `${u.id} uses ${n}`);
      }
    }
  }), { numRuns: runs });
});

test('view: effect edges go forward, between effectful cells', async () => {
  await fc.assert(fc.property(notebook, cells => {
    const pos = new Map(cells.map((c, i) => [c.id, i]));
    const byId = new Map(cells.map(c => [c.id, c]));
    for (const e of viewEdges(cells).filter(e => e.kind === 'effect')) {
      assert.ok(pos.get(e.from) < pos.get(e.to));
      assert.ok(byId.get(e.from).effectful && byId.get(e.to).effectful);
    }
  }), { numRuns: runs });
});

test('view: layout puts cells below what they depend on, without overlaps; up and down are disjoint', async () => {
  await fc.assert(fc.property(notebook, fc.nat(), (cells, pick) => {
    const edges = viewEdges(cells);
    const nodes = new Map(layout(cells, edges).map(n => [n.id, n]));
    const pos = new Map(cells.map((c, i) => [c.id, i]));
    for (const e of edges) {
      if (pos.get(e.from) < pos.get(e.to)) assert.ok(nodes.get(e.to).layer > nodes.get(e.from).layer);
    }
    const places = [...nodes.values()].map(n => `${n.layer}.${n.column}`);
    assert.equal(new Set(places).size, places.length);
    const id = cells[pick % cells.length].id;
    const { up, down } = related(id, edges);
    assert.ok(!up.has(id) && !down.has(id));
    for (const x of up) assert.ok(!down.has(x), `${x} both up and down`);
  }), { numRuns: runs });
});
