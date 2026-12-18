// A Halogen app in the kernel: install halogen, a counter component in a module cell, run it,
// click its button in the cell output and check the count.
//   node test/halogen.mjs [site-url]          (default http://localhost:8001)
import assert from 'node:assert/strict';
import { browser, openNotebook, sleep } from './cdp.mjs';

const site = process.argv[2] || 'http://localhost:8001';
const b = await browser({ timeoutMs: 600_000, profile: process.env.CHROME_PROFILE });
await openNotebook(b, site, 'halogen.ipynb');
const cells = `__nb.content.widgets`;
const text = i => b.evaluate(`${cells}[${i}].model.outputs.toJSON().map(o => o.text ?? o.evalue ?? "").join("")`);
async function run(i) {
  const t0 = Date.now();
  await b.evaluate(`(async () => { jupyterapp.shell.activateById(__nb.id); __nb.content.activeCellIndex = ${i};
    await jupyterapp.commands.execute("notebook:run-cell"); })()`);
  await b.waitFor(`${cells}[${i}].model.executionCount != null && __nb.sessionContext.session.kernel.status === "idle"`, `cell ${i}`);
  return ((Date.now() - t0) / 1000).toFixed(1);
}
// record what the progress line shows while %install runs
await b.evaluate(`window.__progress = []; setInterval(() => {
  const t = ${cells}[0].model.outputs.toJSON().find(o => o.output_type === "display_data")?.data?.["text/plain"];
  if (t && window.__progress.at(-1) !== t) window.__progress.push(t);
}, 50); 0`);
const secs = await run(0);
const shown = await b.evaluate(`window.__progress`);
console.log(`progress line: ${shown.length} states, e.g.`);
for (const t of [shown[1], shown[Math.floor(shown.length / 2)], shown.at(-1)]) console.log('   ', t);
assert.ok(shown.some(t => /downloading \d+\/\d+ package/.test(t)), 'download progress');
assert.ok(shown.some(t => /compiling \d+\/\d+ \S+/.test(t)), 'compile progress');
assert.match(shown.at(-1), /done: \d+ package\(s\), \d+ module\(s\) compiled/);
console.log("[0] install halogen (" + secs + " s):", JSON.stringify((await text(0)).trim()));
assert.match(await text(0), /installed .*halogen@/);
console.log(`[1] module Counter (${await run(1)} s):`, (await text(1)).trim());
assert.match(await text(1), /module Counter compiled/);
console.log(`[2] Counter.main (${await run(2)} s):`, JSON.stringify(await text(2)));

const button = `document.querySelector(".jp-OutputArea #counter")`;
await b.waitFor(`!!${button}`, 'counter button in the output');
assert.equal(await b.evaluate(`${button}.textContent`), 'clicked 0');
for (let k = 0; k < 3; k++) { await b.evaluate(`${button}.click()`); await sleep(100); }
await b.waitFor(`${button}.textContent === "clicked 3"`, 'three clicks');
console.log('after 3 clicks:', await b.evaluate(`${button}.textContent`));
// running the cell again cleans up the old app (onCleanup → dispose) and starts a new one
console.log(`[2] Counter.main again (${await run(2)} s):`, JSON.stringify(await text(2)));
await b.waitFor(`${button}?.textContent === "clicked 0"`, 'a fresh counter');
assert.equal(await b.evaluate(`document.querySelectorAll("#counter").length`), 1);
// an Aff's result (x <- action waits until it completes)
console.log(`[3] msg <- delay ... (${await run(3)} s):`, JSON.stringify(await text(3)));
assert.equal(await text(3), '');
console.log(`[4] msg (${await run(4)} s):`, JSON.stringify(await text(4)));
assert.equal(await text(4), '"waited"\n');
console.log('halogen checks passed');
b.close();
process.exit(0);
