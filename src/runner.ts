// Running compiled cells: the kernel registers a run (the JS to run) and publishes a
// display_data with RUN_MIME and the run's id; the renderer for that MIME type runs `main` in an
// iframe inside the cell's output (DOM, canvas, p5 ...) and forwards console output back to the
// kernel. The JS stays in memory, out of the saved notebook.
import type { IRenderMime } from '@jupyterlab/rendermime-interfaces';
import { Widget } from '@lumino/widgets';

export const RUN_MIME = 'application/vnd.lite-fp.purescript-run+json';

export interface IRunPayload {
  /** emitted JS of the notebook module(s): {Module: {'index.js', 'foreign.js'?}} */
  modules: Record<string, Record<string, string | undefined>>;
  /** base URL of the precompiled core output (…/output/) */
  core: string;
  /** import map entries for foreign modules (npm name -> URL) */
  imports: Record<string, string>;
  /** module and exported function (an Effect) to run */
  main: string;
  fn: string;
}

export interface IRun {
  payload: IRunPayload;
  log(text: string, stream: 'stdout' | 'stderr'): void;
  done(error?: string): void;
}

/** What the saved output holds. */
export interface IRunData {
  runId: string;
}

/** Runs the kernel is waiting for, by id. Outputs of earlier sessions have no entry. */
export const runs = new Map<string, IRun>();

// Linking: the user's modules become blob URLs, imports of core modules point to the static
// core output. Serialized into the iframe, so the blob URLs belong to that document.
function link(modules: IRunPayload['modules'], core: string): Record<string, string> {
  const urls: Record<string, string> = {};
  const blob = (text: string) => URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));
  const visit = (mod: string): string => {
    if (urls[mod]) return urls[mod];
    const files = modules[mod];
    const foreign = files['foreign.js'] !== undefined ? blob(files['foreign.js']!) : undefined;
    const js = files['index.js']!.replace(/from "(\.\.?\/[^"]+)"/g, (_, spec: string) => {
      if (spec === './foreign.js') return `from "${foreign}"`;
      const dep = spec.match(/^\.\.\/([^/]+)\/index\.js$/)![1];
      return `from "${modules[dep] ? visit(dep) : core + dep + '/index.js'}"`;
    });
    return (urls[mod] = blob(js));
  };
  for (const mod of Object.keys(modules)) visit(mod);
  return urls;
}

const json = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c');

function srcdoc(runId: string, p: IRunPayload): string {
  return `<!doctype html><html><head><meta charset="utf-8">
<script type="importmap">${json({ imports: p.imports })}</script>
<script>
  const runId = ${json(runId)};
  const send = (m) => parent.postMessage({ liteFpRun: runId, ...m }, '*');
  const fmt = (a) => a.map(x => typeof x === 'string' ? x : (() => { try { return JSON.stringify(x); } catch { return String(x); } })()).join(' ');
  for (const [name, stream] of [['log', 'stdout'], ['info', 'stdout'], ['warn', 'stderr'], ['error', 'stderr']]) {
    const orig = console[name].bind(console);
    console[name] = (...a) => { orig(...a); send({ log: fmt(a) + '\\n', stream }); };
  }
  addEventListener('error', e => send({ error: String(e.error?.stack ?? e.message) }));
  addEventListener('unhandledrejection', e => send({ error: String(e.reason?.stack ?? e.reason) }));
  new ResizeObserver(() => send({ height: document.documentElement.scrollHeight }))
    .observe(document.documentElement);
</script>
<style>html, body { margin: 0; } body:empty { display: none; }</style>
</head><body><script type="module">
  // bound by name: the bundler may rename the function itself
  const link = (${link.toString()});
  try {
    const urls = link(${json(p.modules)}, ${json(p.core)});
    const m = await import(urls[${json(p.main)}]);
    m[${json(p.fn)}]();
    // let synchronous output and first frames settle before reporting the size and finishing
    await new Promise(r => setTimeout(r, 50));
    send({ height: document.body.children.length ? document.documentElement.scrollHeight : 0, done: true });
  } catch (e) {
    send({ error: String(e?.stack ?? e), done: true });
  }
</script></body></html>`;
}

// --- Source maps: runtime stack traces back to PureScript positions --------------------------

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Decoded "mappings": per generated line, segments [column, source, line, sourceColumn]. */
function decodeMappings(mappings: string): number[][][] {
  const lines: number[][][] = [];
  let source = 0, line = 0, column = 0;
  for (const text of mappings.split(';')) {
    const segments: number[][] = [];
    let generated = 0;
    for (const seg of text.split(',')) {
      if (!seg) continue;
      const values: number[] = [];
      let value = 0, shift = 0;
      for (const ch of seg) {
        const digit = B64.indexOf(ch);
        value += (digit & 31) << shift;
        if (digit & 32) {
          shift += 5;
        } else {
          values.push(value & 1 ? -(value >> 1) : value >> 1);
          value = 0;
          shift = 0;
        }
      }
      generated += values[0];
      if (values.length >= 4) {
        source += values[1];
        line += values[2];
        column += values[3];
        segments.push([generated, source, line, column]);
      }
    }
    lines.push(segments);
  }
  return lines;
}

/** Append the PureScript position to frames like purescript/Mod.js:12:5 (1-based). */
export function mapStack(text: string, modules: IRunPayload['modules']): string {
  const decoded = new Map<string, { sources: string[]; lines: number[][][]; js: string[] } | null>();
  return text.replace(/purescript\/([^\s:()]+)\.js:(\d+):(\d+)/g, (frame, mod: string, l: string, c: string) => {
    if (!decoded.has(mod)) {
      const json = modules[mod]?.['index.js.map'];
      try {
        const map = json ? JSON.parse(json) : undefined;
        const js = (modules[mod]?.['index.js'] ?? '').split('\n');
        decoded.set(mod, map ? { sources: map.sources, lines: decodeMappings(map.mappings), js } : null);
      } catch {
        decoded.set(mod, null);
      }
    }
    const map = decoded.get(mod);
    const segments = map?.lines[+l - 1];
    if (!map || !segments?.length) return frame;
    // the REPL's generated bindings have no PureScript position; purs maps them to an
    // unrelated line, so leave those frames alone
    if (/^var (it|\$dollarmain) = /.test(map.js[+l - 1] ?? '')) return frame;
    // the last segment starting at or before the column, else the line's first one (purs often
    // maps a call only at its arguments; the line is still the same statement)
    const best = segments.filter(seg => seg[0] <= +c - 1).at(-1) ?? segments[0];
    return `${frame} [${map.sources[best[1]]}:${best[2] + 1}:${best[3] + 1}]`;
  });
}

/** Renderer for RUN_MIME: one iframe per output. */
export class RunRenderer extends Widget implements IRenderMime.IRenderer {
  private _frame: HTMLIFrameElement | null = null;
  private _onMessage = (e: MessageEvent) => this._handle(e);

  constructor() {
    super();
    this.addClass('lite-fp-purescript-run');
  }

  async renderModel(model: IRenderMime.IMimeModel): Promise<void> {
    const { runId } = model.data[RUN_MIME] as unknown as IRunData;
    const run = runs.get(runId);
    this.node.textContent = '';
    if (!run) {
      // an output from an earlier session: running it again would repeat its effects
      const note = document.createElement('div');
      note.className = 'lite-fp-purescript-stale';
      note.textContent = 'PureScript output from an earlier session; run the cell again to see it.';
      this.node.appendChild(note);
      return;
    }
    const frame = (this._frame = document.createElement('iframe'));
    frame.style.border = '0';
    frame.style.width = '100%';
    frame.style.height = '0';
    frame.style.display = 'block';
    addEventListener('message', this._onMessage);
    frame.srcdoc = srcdoc(runId, run.payload);
    this.node.appendChild(frame);
  }

  private _handle(e: MessageEvent) {
    if (!this._frame || e.source !== this._frame.contentWindow || !e.data?.liteFpRun) return;
    const { liteFpRun: runId, log, stream, error, height, done } = e.data;
    if (typeof height === 'number') this._frame.style.height = `${height}px`;
    const run = runs.get(runId);
    if (!run) return;
    if (log) run.log(log, stream === 'stderr' ? 'stderr' : 'stdout');
    const mapped = error && mapStack(error, run.payload.modules);
    if (mapped && !done) run.log(mapped + '\n', 'stderr');
    if (done) {
      runs.delete(runId);
      run.done(mapped || undefined);
    }
  }

  dispose(): void {
    removeEventListener('message', this._onMessage);
    super.dispose();
  }
}

export const rendererFactory: IRenderMime.IRendererFactory = {
  safe: false,
  mimeTypes: [RUN_MIME],
  defaultRank: 50,
  createRenderer: () => new RunRenderer()
};
