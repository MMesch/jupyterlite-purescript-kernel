// Reactive notebooks, end to end: run the cells once, change `radius`, check that the pure cells
// that depend on it were re-run, the Effect cell is marked stale and unrelated cells untouched;
// then a second definition of a name is refused and a deleted cell's dependents go stale.
//   node test/reactive.mjs [site-url]          (default http://localhost:8001)
import assert from 'node:assert/strict';
import { browser, openNotebook, sleep } from './cdp.mjs';

const site = process.argv[2] || 'http://localhost:8001';
const b = await browser();
await openNotebook(b, site, 'reactive-checks.ipynb');

const cells = `__nb.content.widgets`;
const idle = `__nb.sessionContext.session.kernel.status === "idle"`;
const text = i => b.evaluate(`${cells}[${i}].model.outputs.toJSON().map(o => o.text ?? o.evalue ?? "").join("")`);
const stale = i => b.evaluate(`${cells}[${i}].hasClass("lite-fp-purescript-stale")`);
const count = i => b.evaluate(`${cells}[${i}].model.executionCount`);
async function run(i) {
  await b.evaluate(`(async () => { jupyterapp.shell.activateById(__nb.id); __nb.content.activeCellIndex = ${i};
    await jupyterapp.commands.execute("notebook:run-cell"); })()`);
  await b.waitFor(`${cells}[${i}].model.executionCount != null && ${idle}`, `cell ${i}`);
}
async function settle() {
  // propagation runs after the triggering cell: wait until the kernel stays idle
  for (let quiet = 0; quiet < 6;) { await sleep(250); quiet = (await b.evaluate(idle)) ? quiet + 1 : 0; }
}
const setSource = (i, src) => b.evaluate(`${cells}[${i}].model.sharedModel.setSource(${JSON.stringify(src)})`);

const n = await b.evaluate(`${cells}.length`);
for (let i = 0; i < n; i++) await run(i);
await settle();
console.log('initial outputs:', await Promise.all([...Array(n).keys()].map(text)));
assert.match(await text(0), /reactive mode on/);
assert.match(await text(3), /^25\.1327/);
assert.match(await text(4), /Area: 12\.566/);

// change radius: area and area * 2.0 re-run, the log cell goes stale, the unrelated cell stays
const before = { unrelated: await count(5), log: await count(4) };
await setSource(1, 'radius :: Number\nradius = 3.0');
await run(1);
await settle();
assert.match(await text(3), /^56\.548/, 'area * 2.0 recomputed');
assert.equal(await stale(4), true, 'log cell stale');
assert.match(await text(4), /Area: 12\.566/, 'stale cell keeps its old output');
assert.equal(await count(4), before.log, 'stale cell not re-run');
assert.equal(await count(5), before.unrelated, 'unrelated cell not re-run');
assert.equal(await stale(3), false);
console.log('after radius = 3.0: area*2 =', (await text(3)).trim(), '| log stale:', await stale(4));

// running the stale cell clears the mark
await run(4);
assert.equal(await stale(4), false);
assert.match(await text(4), /Area: 28\.27/);

// a second definition of radius in another cell is refused
await setSource(5, 'radius = 5.0');
await run(5);
assert.match(await text(5), /radius is already defined in another cell/);
console.log('conflict refused:', (await text(5)).split('.')[0]);

// deleting the area cell marks its dependents stale
await b.evaluate(`(async () => { __nb.content.activeCellIndex = 2; await jupyterapp.commands.execute("notebook:delete-cell"); })()`);
await setSource(4, 'other = 1');  // was the conflicting radius cell, now index 4
await run(4);
await settle();
assert.equal(await stale(2), true, 'area * 2.0 stale after deleting area');
console.log('after deleting area: area * 2.0 stale:', await stale(2));

// effects through a shared handle: running Ref.modify again makes the later Ref.read stale
async function add(src) {
  const i = await b.evaluate(`(async () => { __nb.content.activeCellIndex = ${cells}.length - 1;
    await jupyterapp.commands.execute("notebook:insert-cell-below"); return __nb.content.activeCellIndex; })()`);
  await setSource(i, src);
  await run(i);
  await settle();
  return i;
}
await add('import Effect.Ref as Ref');
const make = await add('counter <- Ref.new 0');
const modify = await add('Ref.modify (_ + 1) counter');
const read = await add('Ref.read counter');
assert.match(await text(read), /^1\n/);
assert.equal(await stale(read), false);
await run(modify);
await settle();
assert.match(await text(modify), /^2\n/);
assert.equal(await stale(read), true, 'Ref.read stale after Ref.modify ran again');
assert.equal(await stale(make), false, 'the cell that created the Ref is not affected');
await run(read);
assert.match(await text(read), /^2\n/);
console.log('effect through a handle: Ref.read went stale after Ref.modify, then read', (await text(read)).trim());
console.log('reactive checks passed');
b.close();
process.exit(0);
