// A Halogen app in the kernel: install halogen, a counter component in a module cell, run it,
// click its button inside the output iframe and check the count.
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
const secs = await run(0);
console.log("[0] install halogen (" + secs + " s):", JSON.stringify((await text(0)).trim()));
assert.match(await text(0), /installed .*halogen@/);
console.log(`[1] module Counter (${await run(1)} s):`, (await text(1)).trim());
assert.match(await text(1), /module Counter compiled/);
console.log(`[2] Counter.main (${await run(2)} s):`, JSON.stringify(await text(2)));

const button = `document.querySelector(".jp-OutputArea iframe")?.contentDocument?.getElementById("counter")`;
await b.waitFor(`!!${button}`, 'counter button in the output');
assert.equal(await b.evaluate(`${button}.textContent`), 'clicked 0');
for (let k = 0; k < 3; k++) { await b.evaluate(`${button}.click()`); await sleep(100); }
await b.waitFor(`${button}.textContent === "clicked 3"`, 'three clicks');
const height = await b.evaluate(`document.querySelector(".jp-OutputArea iframe").style.height`);
console.log('after 3 clicks:', await b.evaluate(`${button}.textContent`), '| iframe height:', height);
console.log('halogen checks passed');
b.close();
process.exit(0);
