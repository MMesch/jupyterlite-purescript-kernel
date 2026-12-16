// Headless Chromium over the DevTools protocol, for the notebook tests (no puppeteer).
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Start chromium on about:blank; returns helpers bound to its page. */
export async function browser({ timeoutMs = 180_000, port = 9333, profile } = {}) {
  const chrome = spawn('chromium', [
    '--headless=new', '--no-sandbox', '--disable-gpu', `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile ?? mkdtempSync(join(tmpdir(), 'cdp-'))}`, 'about:blank',
  ], { stdio: 'ignore' });
  process.on('exit', () => chrome.kill());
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
  ws.addEventListener('message', ev => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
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
    throw new Error(`timeout waiting for ${what}`);
  };
  await send('Runtime.enable');
  return { send, evaluate, waitFor, close: () => chrome.kill() };
}

/** Open a notebook in a JupyterLite site (needs exposeAppInBrowser); window.__nb is its panel. */
export async function openNotebook(b, site, path) {
  await b.send('Page.navigate', { url: `${site}/lab/index.html` });
  await b.waitFor(`!!window.jupyterapp?.serviceManager`, 'app');
  await b.evaluate(`(async () => { await jupyterapp.restored;
    window.__nb = await jupyterapp.commands.execute("docmanager:open", { path: ${JSON.stringify(path)} });
    await window.__nb.context.ready; })()`);
  await b.waitFor(`(() => { const k = __nb.sessionContext.session?.kernel; return k && k.status === "idle"; })()`, 'kernel idle');
}
