// The dependency view (test/notebooks/deps-checks.ipynb): %deps on, run all cells, check the line
// under each cell (name and effect dependencies), the highlight of related cells and the graph
// in the side panel.
//   node test/deps.mjs [site-url]          (default http://localhost:8001)
import assert from 'node:assert/strict';
import { browser, openNotebook } from './cdp.mjs';

const site = process.argv[2] || 'http://localhost:8001';
const b = await browser({ timeoutMs: 300_000 });
await openNotebook(b, site, 'deps-checks.ipynb');
const cells = `__nb.content.widgets`;
await b.evaluate(`(async () => { jupyterapp.shell.activateById(__nb.id);
  await jupyterapp.commands.execute("notebook:run-all-cells"); })()`);
await b.waitFor(`${cells}.every(c => c.model.type !== "code" || c.model.executionCount != null) &&
  __nb.sessionContext.session.kernel.status === "idle"`, 'all cells');
await b.waitFor(`!!${cells}[7].node.querySelector(".lite-fp-purescript-deps")`, 'dependency lines');

const line = i => b.evaluate(`${cells}[${i}].node.querySelector(".lite-fp-purescript-deps")?.textContent ?? ""`);
const expected = {
  2: 'used by [4] [6]  ·  ⚡ effect',                        // counter <- Ref.new 0
  3: 'uses counter ← [3]  ·  used by [5]',                    // tick = ... counter
  4: 'uses tick ← [4]  ·  ⚡ counter before [6]',              // tick (touches counter)
  5: 'uses counter ← [3]  ·  ⚡ counter after [5]',            // Ref.read counter
  6: 'used by [8]',
  7: 'uses square ← [7]',
};
for (const [i, want] of Object.entries(expected)) {
  const got = await line(i);
  console.log(`[${i}] ${got}`);
  assert.equal(got, want, `cell ${i}`);
}

// the active cell's upstream and downstream cells are highlighted
await b.evaluate(`__nb.content.activeCellIndex = 4`);
const marks = await b.evaluate(`${cells}.map((c, i) => c.hasClass("lite-fp-purescript-dep-up") ? "up" + i : c.hasClass("lite-fp-purescript-dep-down") ? "down" + i : "").filter(Boolean).join(" ")`);
console.log('highlight for cell 4:', marks);
assert.equal(marks, 'up2 up3 down5');

// the side panel: one node per cell in the graph, 4 name edges and 1 effect edge
const graph = await b.evaluate(`(() => { const svg = document.querySelector("#lite-fp-purescript-deps-panel svg");
  return svg && { nodes: svg.querySelectorAll(".lite-fp-deps-node").length,
    names: svg.querySelectorAll(".lite-fp-deps-edge-name").length,
    effects: svg.querySelectorAll(".lite-fp-deps-edge-effect").length,
    labels: [...svg.querySelectorAll(".lite-fp-deps-label-effect")].map(t => t.textContent) }; })()`);
console.log('graph:', JSON.stringify(graph));
assert.deepEqual(graph, { nodes: 7, names: 4, effects: 1, labels: ['⚡ counter'] });

// saved in the notebook; %deps off removes the lines
assert.equal(await b.evaluate(`__nb.model.getMetadata("purescript")?.deps`), true);
await b.evaluate(`(async () => { __nb.content.activeCellIndex = 0;
  __nb.content.activeCell.model.sharedModel.setSource("%deps off");
  await jupyterapp.commands.execute("notebook:run-cell"); })()`);
await b.waitFor(`!${cells}[7].node.querySelector(".lite-fp-purescript-deps")`, 'lines removed');
console.log('deps checks passed');
b.close();
process.exit(0);
