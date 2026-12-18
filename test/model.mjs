// %model (test/notebooks/model-checks.ipynb): a module cell and notebook definitions as a class
// diagram and a module graph (Mermaid, rendered by JupyterLab) and as JSON.
//   node test/model.mjs [site-url]          (default http://localhost:8001)
import assert from 'node:assert/strict';
import { browser, openNotebook } from './cdp.mjs';

const site = process.argv[2] || 'http://localhost:8001';
const b = await browser({ timeoutMs: 300_000 });
if (process.env.SCREENSHOT) await b.send('Emulation.setDeviceMetricsOverride', { width: 1300, height: 1000, deviceScaleFactor: 1, mobile: false });
await openNotebook(b, site, 'model-checks.ipynb');
const cells = `__nb.content.widgets`;
await b.evaluate(`(async () => { jupyterapp.shell.activateById(__nb.id); await jupyterapp.commands.execute("notebook:run-all-cells"); })()`);
await b.waitFor(`${cells}.every(c => c.model.executionCount != null) && __nb.sessionContext.session.kernel.status === "idle"`, 'all cells');
const data = (i, mime) => b.evaluate(`${cells}[${i}].model.outputs.toJSON().map(o => o.data?.[${JSON.stringify(mime)}]).find(Boolean)`);

const classes = await data(2, 'text/vnd.mermaid');
assert.match(classes, /^classDiagram/);
assert.match(classes, /class Shop_Storage\["Storage m"\]/);
assert.match(classes, /Notebook_functions \.\.> Shop_Cart/);
const modules = await data(3, 'text/vnd.mermaid');
assert.match(modules, /Notebook --> Shop/);
const calls = await data(4, 'text/vnd.mermaid');
assert.match(calls, /^flowchart LR/);
for (const e of ['Notebook_report --> Notebook_orderTotal', 'Notebook_orderTotal --> Shop_total', 'Notebook_persist --> Shop_save']) assert.ok(calls.includes(e), e);
const fromReport = await data(5, 'text/vnd.mermaid');
assert.ok(fromReport.includes('Notebook_orderTotal --> Notebook_discount') && !fromReport.includes('persist'));
const json = await data(6, 'application/json');
assert.deepEqual(json.modules.map(m => m.name), ['Shop', 'Notebook']);
const err = await b.evaluate(`${cells}[7].model.outputs.toJSON().map(o => o.evalue).find(Boolean)`);
assert.match(err, /unknown module Nope; there are: Shop, Notebook/);

// JupyterLab draws the diagrams (its Mermaid renderer shows them as an SVG image)
const img = i => `${cells}[${i}].node.querySelector(".jp-RenderedMermaid img")`;
await b.waitFor(`${img(2)}?.naturalWidth > 0 && ${img(3)}?.naturalWidth > 0 && ${img(4)}?.naturalWidth > 0`, 'rendered diagrams');
const sizes = await b.evaluate(`[2, 3, 4].map(i => { const m = ${cells}[i].node.querySelector(".jp-RenderedMermaid img"); return m.naturalWidth + "x" + m.naturalHeight; })`);
console.log('class diagram / module graph / call graph drawn:', sizes.join(' / '));
if (process.env.SCREENSHOT) {
  await b.evaluate(`${cells}[${process.env.SHOT_CELL ?? 2}].node.scrollIntoView({ block: 'start' }); 0`);
  await new Promise(r => setTimeout(r, 800));
  const shot = await b.send('Page.captureScreenshot', { format: 'png' });
  (await import('node:fs')).writeFileSync(process.env.SCREENSHOT, Buffer.from(shot.data ?? shot.result?.data, 'base64'));
}
console.log('model checks passed');
b.close();
process.exit(0);
