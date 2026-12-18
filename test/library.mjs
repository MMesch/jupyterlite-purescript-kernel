// The library without Jupyter (src/lib.ts, dist-web/): examples/playground.html runs its example
// cells (a definition kept between cells, :type, a module cell with %%js, drawing into the output),
// then the session directly: errors, %model, completion and the type under the cursor.
//   node build-web.mjs && python3 scripts/serve.py . --port 8002
//   node test/library.mjs [url]     (default http://localhost:8002/examples/playground.html)
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { browser } from './cdp.mjs';

const url = process.argv[2] || 'http://localhost:8002/examples/playground.html';
const b = await browser({ timeoutMs: 120_000 });
await b.send('Emulation.setDeviceMetricsOverride', { width: 1000, height: 1400, deviceScaleFactor: 1, mobile: false });
await b.send('Page.navigate', { url });
await b.waitFor(`!!window.ps`, 'compiler ready');
console.log(await b.evaluate(`document.getElementById("status").textContent`));

const outputs = await b.evaluate(`(async () => {
  const results = [];
  for (const cell of document.querySelectorAll(".cell")) {
    const r = await cell.execute();
    results.push({ status: r.status, text: cell.querySelector(".out").textContent, canvases: cell.querySelectorAll("canvas").length });
  }
  return results;
})()`);
outputs.forEach((o, i) => console.log(`[${i}] ${o.status} ${JSON.stringify(o.text)}${o.canvases ? ` canvases: ${o.canvases}` : ''}`));
assert.ok(outputs.every(o => o.status === 'ok'), 'all example cells run');
assert.equal(outputs[1].text, '[1,4,9,16,25,36,49,64,81,100]\n');
assert.match(outputs[2].text, /Array Int/);
assert.match(outputs[4].text, /module Draw compiled/);
assert.equal(outputs[5].canvases, 1, 'drawn into the output');

// the session directly
const direct = await b.evaluate(`(async () => {
  const log = [];
  const run = async code => {
    const out = [];
    const r = await ps.execute(code, { log: t => out.push(t), display: d => out.push(d["text/plain"]) });
    return { ...r, out: out.join("") };
  };
  return {
    error: await run("squares + 1"),
    record: await run("person = { name: \\"Ada\\", born: 1815 }"),
    model: await run("%model json"),
    complete: await ps.complete("person.na"),
    names: await ps.complete("squ"),
    inspect: await ps.inspect("squares"),
  };
})()`);
console.log('error:', direct.error.ename, '-', direct.error.evalue);
assert.equal(direct.error.status, 'error');
assert.equal(direct.error.ename, 'CompileError');
assert.equal(direct.record.status, 'ok');
assert.match(direct.model.out, /"modules"/);
console.log('complete person.na:', JSON.stringify(direct.complete), ' squ:', JSON.stringify(direct.names));
assert.deepEqual(direct.complete.matches, ['name']);
assert.ok(direct.names.matches.includes('squares'));
console.log('inspect:', direct.inspect);
assert.equal(direct.inspect, 'squares :: Array Int');

if (process.env.SCREENSHOT) {
  const shot = await b.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(process.env.SCREENSHOT, Buffer.from(shot.data ?? shot.result?.data, 'base64'));
}
console.log('library checks passed');
b.close();
process.exit(0);
