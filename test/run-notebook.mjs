// Headless smoke test: open a notebook in a served JupyterLite site, run all cells, print
// outputs and timings. Talks CDP directly (no puppeteer), using chromium from the dev shell.
//
//   node run-notebook.mjs [url] [timeout-seconds]
//   default url: http://localhost:8000/lab/index.html?path=hello.ipynb
// Env: RUN_EACH=1 runs cells one by one (continues after errors), CHROME_PROFILE=dir keeps the
// browser profile (IndexedDB, caches) between runs, SCREENSHOT=file.png saves the last cells,
// COMMANDS=regex lists matching app command ids (to see which extensions loaded),
// OUTPUT_CHARS=n prints up to n characters per output (default 300).
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const url = process.argv[2] || 'http://localhost:8000/lab/index.html?path=hello.ipynb';
const timeoutMs = Number(process.argv[3] || 180) * 1000;
const port = 9333;

const chrome = spawn('chromium', [
  '--headless=new', '--no-sandbox', '--disable-gpu', `--remote-debugging-port=${port}`,
  `--user-data-dir=${process.env.CHROME_PROFILE ?? mkdtempSync(join(tmpdir(), 'cdp-'))}`, 'about:blank',
], { stdio: 'ignore' });
process.on('exit', () => chrome.kill());

const sleep = ms => new Promise(r => setTimeout(r, ms));
let target;
for (let i = 0; i < 50 && !target; i++) {
  await sleep(200);
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    target = list.find(t => t.type === 'page');
  } catch {}
}
if (!target) throw new Error('chromium did not start');

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
let nextId = 1;
const pending = new Map();
let bytes = 0;
ws.addEventListener('message', ev => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  if (msg.method === 'Network.loadingFinished') bytes += msg.params.encodedDataLength;
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error')
    console.error('[console]', msg.params.args.map(a => a.value ?? a.description).join(' '));
  if (msg.method === 'Runtime.exceptionThrown')
    console.error('[exception]', msg.params.exceptionDetails.exception?.description);
});
const send = (method, params = {}) => new Promise(resolve => {
  const id = nextId++;
  pending.set(id, resolve);
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async expr => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description);
  return r.result?.result?.value;
};
const waitFor = async (expr, what) => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try { if (await evaluate(expr)) return; } catch {}
    await sleep(250);
  }
  const state = await evaluate(`({ url: location.href, title: document.title,
    app: typeof window.jupyterapp, widget: window.jupyterapp?.shell?.currentWidget?.constructor?.name })`)
    .catch(e => String(e));
  throw new Error(`timeout waiting for ${what}: ${JSON.stringify(state)}`);
};

await send('Network.enable');
await send('Runtime.enable');
const t0 = Date.now();
await send('Page.navigate', { url });
const lap = label => console.log(`${label}: ${((Date.now() - t0) / 1000).toFixed(1)} s`);

// the lab URL's ?path= is dropped by JupyterLite 0.8, so open the notebook through the app
// (needs exposeAppInBrowser in jupyter-lite.json)
const nbPath = new URL(url).searchParams.get("path") ?? "hello.ipynb";
await waitFor(`!!window.jupyterapp?.serviceManager`, "app");
await evaluate(`(async () => { await jupyterapp.restored;
  window.__nb = await jupyterapp.commands.execute("docmanager:open", { path: ${JSON.stringify(nbPath)} });
  await window.__nb.context.ready; })()`);
lap("notebook open");
await waitFor(`(() => { const k = __nb.sessionContext.session?.kernel;
  return k && k.status === "idle"; })()`, "kernel idle");
lap("kernel idle");
const info = await evaluate(`(async () => { const k = __nb.sessionContext.session.kernel;
  const i = await k.info; return { name: k.name, banner: i.banner, lang: i.language_info?.name }; })()`);
console.log("kernel:", JSON.stringify(info));

const t1 = Date.now();
if (process.env.RUN_EACH) {
  // one cell at a time, continuing after errors (run-all stops at the first one)
  const n = await evaluate(`__nb.content.widgets.length`);
  for (let i = 0; i < n; i++) {
    const code = await evaluate(`__nb.content.widgets[${i}].model.type === "code"`);
    if (!code) continue;
    await evaluate(`(async () => { jupyterapp.shell.activateById(__nb.id); __nb.content.activeCellIndex = ${i};
      await jupyterapp.commands.execute("notebook:run-cell"); })()`);
    await waitFor(`__nb.content.widgets[${i}].model.executionCount != null &&
      __nb.sessionContext.session.kernel.status === "idle"`, `cell ${i}`);
  }
} else {
await evaluate(`(async () => { jupyterapp.shell.activateById(__nb.id);
  await jupyterapp.commands.execute("notebook:run-all-cells"); })()`);
// run-all stops at the first error, so also stop waiting once the kernel is idle again
await sleep(1000);
await waitFor(`(() => { const cells = __nb.content.widgets.filter(c => c.model.type === "code");
  return cells.every(c => c.model.executionCount != null) ||
    __nb.sessionContext.session.kernel.status === "idle" && !__nb.content.widgets.some(c => c.model.type === "code" && c.model.executionCount == null && c.promptNode?.textContent?.includes("*")); })()`, "cells done");
}
console.log(`run all cells: ${((Date.now() - t1) / 1000).toFixed(1)} s`);

const outputs = await evaluate(`__nb.content.widgets
  .filter(c => c.model.type === "code")
  .map(c => ({ src: c.model.sharedModel.source, out: c.model.outputs.toJSON() }))`);
for (const { src, out } of outputs) {
  console.log(">>>", src.replace(/\n/g, "\n    "));
  for (const o of out) console.log("   ", JSON.stringify(o.text ?? o.data ?? o).slice(0, Number(process.env.OUTPUT_CHARS || 300)));
}
// canvases drawn inside output iframes (e.g. p5), and an optional screenshot of the last cells
const canvases = await evaluate(`[...document.querySelectorAll(".jp-OutputArea iframe")]
  .flatMap(f => [...(f.contentDocument?.querySelectorAll("canvas") ?? [])]).map(c => c.width + "x" + c.height)`);
console.log("canvases in outputs:", JSON.stringify(canvases));
if (process.env.SCREENSHOT) {
  await send("Emulation.setDeviceMetricsOverride", { width: 1000, height: 900, deviceScaleFactor: 1, mobile: false });
  await evaluate(`__nb.content.widgets.at(-1).node.scrollIntoView({ block: "end" })`);
  await sleep(500);
  const shot = await send("Page.captureScreenshot", { format: "png" });
  (await import("node:fs")).writeFileSync(process.env.SCREENSHOT, Buffer.from(shot.result.data, "base64"));
}
if (process.env.COMMANDS) {
  const ids = await evaluate(`jupyterapp.commands.listCommands().filter(c => new RegExp(${JSON.stringify(process.env.COMMANDS)}, "i").test(c))`);
  console.log("commands:", ids.length, JSON.stringify(ids.slice(0, 25)));
}
console.log(`transferred: ${(bytes / 1e6).toFixed(1)} MB`);
process.exit(0);
