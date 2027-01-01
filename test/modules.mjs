// Module cells and their JavaScript, run again (test/notebooks/module-checks.ipynb, reactive mode;
// the site needs jupyterlab-reactive, which marks stale cells and re-runs dependents):
// changing the %%js cell recompiles the module although cells already use it; pure cells that use
// it are re-run with the new JavaScript, Effect cells are marked stale (foreign imports are pure or
// effectful by their type).
//   node test/modules.mjs [site-url]          (default http://localhost:8001)
import assert from 'node:assert/strict';
import { browser, openNotebook, sleep } from './cdp.mjs';

const site = process.argv[2] || 'http://localhost:8001';
const b = await browser();
await openNotebook(b, site, 'module-checks.ipynb');
const cells = `__nb.content.widgets`;
const idle = `__nb.sessionContext.session.kernel.status === "idle"`;
const text = i => b.evaluate(`${cells}[${i}].model.outputs.toJSON().map(o => o.text ?? o.evalue ?? "").join("")`);
const stale = i => b.evaluate(`${cells}[${i}].hasClass("jp-reactive-stale")`);
async function run(i) {
  await b.evaluate(`(async () => { jupyterapp.shell.activateById(__nb.id); __nb.content.activeCellIndex = ${i};
    await jupyterapp.commands.execute("notebook:run-cell"); })()`);
  await b.waitFor(`${cells}[${i}].model.executionCount != null && ${idle}`, `cell ${i}`);
}
async function settle() {
  for (let quiet = 0; quiet < 6;) { await sleep(250); quiet = (await b.evaluate(idle)) ? quiet + 1 : 0; }
}
const setSource = (i, src) => b.evaluate(`${cells}[${i}].model.sharedModel.setSource(${JSON.stringify(src)})`);

for (let i = 0; i < 6; i++) await run(i);
await settle();
assert.match(await text(2), /module M compiled/);
assert.equal(await text(4), '43\n');
assert.equal(await text(5), 'say: 42\n');

// new JavaScript: the module is recompiled although x already uses it
await setSource(1, '%%js M\nexport const twice = n => n * 3;\nexport const say = s => () => console.log("say: " + s);');
await run(1);
await settle();
assert.match(await text(1), /module M compiled/, 'recompiled with the new JavaScript');
console.log('after changing the JavaScript: x + 1 =', (await text(4)).trim(), '| effect cell stale:', await stale(5));
assert.equal(await text(4), '64\n', 'pure cells re-run: x = twice 21 = 63');
assert.equal(await stale(5), true, 'the Effect cell is marked stale, not re-run');
assert.equal(await text(5), 'say: 42\n', 'it keeps its old output');
await run(5);
assert.equal(await text(5), 'say: 63\n');
console.log('module checks passed');
b.close();
process.exit(0);
