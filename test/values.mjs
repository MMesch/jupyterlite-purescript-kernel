// Values are computed once and kept (test/notebooks/values-checks.ipynb): a definition is
// evaluated when its cell runs, state (a Ref) persists between cells, redefinitions and
// instances in their own cells work, a cell draws into its output (Kernel.Output), cleanup
// actions run when the output goes away, and `x <- action` keeps an action's result.
//   node test/values.mjs [site-url]          (default http://localhost:8001)
import assert from 'node:assert/strict';
import { browser, openNotebook } from './cdp.mjs';

const site = process.argv[2] || 'http://localhost:8001';
const b = await browser({ timeoutMs: 300_000 });
await openNotebook(b, site, 'values-checks.ipynb');
const cells = `__nb.content.widgets`;
const text = i => b.evaluate(`${cells}[${i}].model.outputs.toJSON().map(o => o.text ?? o.evalue ?? "").join("")`);
async function run(i) {
  await b.evaluate(`(async () => { jupyterapp.shell.activateById(__nb.id); __nb.content.activeCellIndex = ${i};
    await jupyterapp.commands.execute("notebook:run-cell"); })()`);
  await b.waitFor(`${cells}[${i}].model.executionCount != null && __nb.sessionContext.session.kernel.status === "idle"`, `cell ${i}`);
  return text(i);
}

const expected = [
  '',                        // imports
  'computing x\n',           // x is evaluated when its cell runs ...
  '42\n',                    // ... and not again when used
  '',                        // counter = a Ref
  '1\n',
  '2\n',                     // the Ref kept its state
  '',                        // f uses x
  '',                        // x redefined
  '42\n',                    // f keeps the x it was built with (like ghci)
  '',                        // data Color
  '',                        // instance Show Color in its own cell
  'green\n',
  '',                        // map = 3 (hides Prelude's map)
  '3\n',
  '',                        // draws into its output
];
for (const [i, want] of expected.entries()) {
  const got = await run(i);
  console.log(`[${i}] ${JSON.stringify(got)}`);
  assert.equal(got, want, `cell ${i}`);
}
// running a cell again keeps using the same state
assert.equal(await run(5), '3\n', 'cell 5 again');
const drawn = await b.evaluate(`${cells}[14].node.querySelector(".lite-fp-purescript-output")?.textContent`);
console.log('cell 14 output element:', JSON.stringify(drawn));
assert.equal(drawn, 'drawn into the output');
// one hidden runtime page for the session, no iframes in outputs
assert.equal(await b.evaluate(`document.querySelectorAll(".jp-OutputArea iframe").length`), 0);

// cleanup: running cell 16 again removes its old output, which runs its onCleanup action
const steps = [
  [15, ''],                 // cleaned = a Ref
  [16, ''],                 // onCleanup (count up)
  [17, '0\n'],
  [16, ''],                 // again: the first output's cleanup ran
  [17, '1\n'],
  [18, ''],                 // start <- Ref.read counter (an Effect's result, kept)
  [19, '30\n'],
  [5, '4\n'],               // the Ref changes; start does not
  [19, '30\n'],
  [20, ''],                 // xs <- pure [1, 2, 3] (any monad runs as an Effect), and a definition
  [21, '[1,2,3,1,2,3]\n'],
];
for (const [i, want] of steps) {
  const got = await run(i);
  console.log(`[${i}] ${JSON.stringify(got)}`);
  assert.equal(got, want, `cell ${i}`);
}
const bad = await run(22);
console.log('[22]', JSON.stringify(bad));
assert.match(bad, /bad <- \.\.\. needs an Effect or Aff action; this has type/);
console.log('values checks passed');
b.close();
process.exit(0);
