// Python in the kernel (test/notebooks/python-checks.ipynb): %%python cells and Kernel.Python
// share the session's Python (pyjs, packages from emscripten-forge); values cross both ways.
// Needs the network (jsDelivr, emscripten-forge).
//   node test/python.mjs [site-url]          (default http://localhost:8001)
import assert from 'node:assert/strict';
import { browser, openNotebook } from './cdp.mjs';

const site = process.argv[2] || 'http://localhost:8001';
const b = await browser({ timeoutMs: 600_000 });
await openNotebook(b, site, 'python-checks.ipynb');
const cells = `__nb.content.widgets`;
const text = i => b.evaluate(`${cells}[${i}].model.outputs.toJSON().map(o => o.text ?? o.evalue ?? "").join("")`);
async function run(i) {
  const t0 = Date.now();
  await b.evaluate(`(async () => { jupyterapp.shell.activateById(__nb.id); __nb.content.activeCellIndex = ${i};
    await jupyterapp.commands.execute("notebook:run-cell"); })()`);
  await b.waitFor(`${cells}[${i}].model.executionCount != null && __nb.sessionContext.session.kernel.status === "idle"`, `cell ${i}`);
  return ((Date.now() - t0) / 1000).toFixed(1);
}

const expected = [
  /^Python 3\.\d+\.\d+\n42\n$/,                // %%python: print and the last value
  /^installed numpy \(Python\) in [\d.]+ s\n$/,
  /^array\(\[ 0\., +1\., +4\., +9\., 16\.\]\)\n$/,
  /^$/,                                         // py <- Py.python (the same interpreter)
  /^\[0\.0,1\.0,4\.0,9\.0,16\.0\]\n$/,          // numpy array -> Array Number
  /^$/,
  /^Ada 1816 42\n$/,                            // a record and a function in Python
  /^$/,
  /^6\.0\n$/,                                   // a dict as a record
  /^Nothing\n$/,                                // None as Maybe
  /^Error: Kernel\.Python: Type mismatch: expected Number, found String$/,
  /^ZeroDivisionError: division by zero$/,      // a Python error's summary
  /^$/,
  /^5\n$/,                                      // Python calls a 2-argument PureScript function
];
for (const [i, want] of expected.entries()) {
  const secs = await run(i);
  const got = await text(i);
  console.log(`[${i}] (${secs} s) ${JSON.stringify(got)}`);
  assert.match(got, want, `cell ${i}`);
}
console.log('python checks passed');
b.close();
process.exit(0);
