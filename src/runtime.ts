// The runtime of a kernel session: one hidden page in which all compiled cells run, like a
// JavaScript kernel's. A module is evaluated once and stays loaded, so later cells reuse what
// earlier ones computed (each definition cell is a module PSCI.CellN, see repl-core/Main.hs).
// The page is same-origin with the notebook, so cells draw into their output element there
// (Kernel.Output.element); console output and errors go to the running cell. `x <- action`
// cells run their action here and hand the result to their module (Kernel.Output-like global
// __purescriptKernel.bound). What a cell registers with Kernel.Output.onCleanup runs when its
// output goes away (runner.ts calls cleanUp). Python (pyjs, started on first use) runs here too:
// Kernel.Python and %%python cells share it.

/** Emitted JS by module: {Module: {'index.js', 'index.js.map'?, 'foreign.js'?}} */
export type Modules = Record<string, Record<string, string | undefined>>;

/** What to do with an input's modules (repl-core/app-repl/Main.hs, "steps"). */
export type Step =
  | { cell: string }
  | { bind: { action: string; aff: boolean; cell: string; name: string } };

export interface IRunOptions {
  /** JS of all modules that are not in the static core output */
  modules: Modules;
  /** npm names in foreign modules -> ES module URLs (%install-js) */
  imports: Record<string, string>;
  /** cell modules to evaluate and actions to bind, in order */
  steps: Step[];
  /** then run this exported Effect */
  main?: { module: string; fn: string };
  /** the cell's output element (Kernel.Output.element) */
  output: HTMLElement;
  log(text: string, stream: 'stdout' | 'stderr'): void;
}

interface IActive {
  output: HTMLElement;
  log: IRunOptions['log'];
  errors: string[];
}

// p5 and other libraries listen for input on their own window, which is the hidden page; the
// events happen in the notebook's window, so they are forwarded
const FORWARDED = [
  'mousemove', 'mousedown', 'mouseup', 'click', 'dblclick', 'wheel', 'contextmenu',
  'pointermove', 'pointerdown', 'pointerup', 'keydown', 'keyup', 'keypress'
];

/** Cleanup actions (Kernel.Output.onCleanup) by output element. */
const cleanups = new WeakMap<HTMLElement, (() => void)[]>();

/** Run the cleanup actions of an output that goes away (newest first). */
export function cleanUp(output: HTMLElement): void {
  const actions = cleanups.get(output) ?? [];
  cleanups.delete(output);
  for (const action of actions.reverse()) {
    try {
      action();
    } catch (e) {
      // the runtime may be gone (kernel restarted); nothing is left to clean up then
      console.warn('PureScript cleanup failed:', e);
    }
  }
}

/** pyjs: CPython from emscripten-forge with a JS FFI (replace with `%install-js pyjs URL`). */
export const PYJS_URL = 'https://cdn.jsdelivr.net/npm/@derthorsten/pyjs@7.0.0/dist/index.js';

const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<script type="module">window.__import = url => import(url);</script></body></html>`;

export class Runtime {
  private _frame: HTMLIFrameElement;
  private _window: Promise<any>;
  /** linked modules: blob URL, and what it was linked from (a module is linked once per text) */
  private _linked = new Map<string, { source: string; url: string }>();
  private _active: IActive | null = null;
  /** results of `x <- action` by cell module and name, for their foreign modules */
  private _bound = new Map<string, unknown>();
  private _python: Promise<any> | undefined;
  private _forward = (e: Event) => {
    const win = this._frame.contentWindow as any;
    const Ctor = win?.[e.constructor.name];
    if (Ctor) win.dispatchEvent(new Ctor(e.type, e));
  };

  /**
   * core: base URL of the precompiled core output (…/output/); imports: the %install-js mappings
   * (for pyjs)
   */
  constructor(
    private _core: string,
    private _imports: () => Record<string, string> = () => ({})
  ) {
    const frame = (this._frame = document.createElement('iframe'));
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    // not display: none, which would stop requestAnimationFrame (p5's draw loop)
    Object.assign(frame.style, {
      position: 'fixed', left: '0', top: '0', width: '1px', height: '1px',
      border: '0', opacity: '0', pointerEvents: 'none'
    });
    this._window = new Promise(resolve => {
      frame.addEventListener('load', () => resolve(this._setUp(frame.contentWindow)), { once: true });
    });
    frame.srcdoc = PAGE;
    document.body.appendChild(frame);
    for (const type of FORWARDED) window.addEventListener(type, this._forward, { capture: true, passive: true });
  }

  dispose(): void {
    for (const type of FORWARDED) window.removeEventListener(type, this._forward, { capture: true });
    // stops everything still running (timers, draw loops, apps)
    this._frame.remove();
    for (const { url } of this._linked.values()) URL.revokeObjectURL(url);
    this._linked.clear();
  }

  private _setUp(win: any): any {
    const fmt = (args: unknown[]) => args.map(x => {
      if (typeof x === 'string') return x;
      try {
        return JSON.stringify(x);
      } catch {
        return String(x);
      }
    }).join(' ');
    for (const [name, stream] of [['log', 'stdout'], ['info', 'stdout'], ['warn', 'stderr'], ['error', 'stderr']] as const) {
      const original = win.console[name].bind(win.console);
      win.console[name] = (...args: unknown[]) => {
        original(...args);
        this._active?.log(fmt(args) + '\n', stream);
      };
    }
    const error = (text: string) => this._active?.errors.push(text);
    win.addEventListener('error', (e: any) => error(String(e.error?.stack ?? e.message)));
    win.addEventListener('unhandledrejection', (e: any) => error(String(e.reason?.stack ?? e.reason)));
    // Kernel.Output (kernel-lib/src/Kernel/Output.js) and bind cells (Main.hs)
    win.__purescriptKernel = {
      running: () => !!this._active,
      output: () => this._active?.output,
      onCleanup: (action: () => void) => {
        const output = this._active!.output;
        cleanups.set(output, [...(cleanups.get(output) ?? []), action]);
      },
      bound: (cell: string, name: string) => this._bound.get(`${cell}.${name}`),
      python: () => this.python()
    };
    return win;
  }

  /** Evaluate cell modules and run main; resolves with an error text if something failed. */
  async run(options: IRunOptions): Promise<string | undefined> {
    const win = await this._window;
    const active: IActive = (this._active = { output: options.output, log: options.log, errors: [] });
    try {
      const url = (mod: string) => this._link(mod, options.modules, options.imports);
      for (const step of options.steps) {
        if ('bind' in step) {
          const { action, aff, cell, name } = step.bind;
          const it = (await win.__import(url(action))).it;
          this._bound.set(`${cell}.${name}`, aff ? await this._runAff(it, url) : it());
          await win.__import(url(cell));
        } else {
          await win.__import(url(step.cell));
        }
      }
      if (options.main) {
        const m = await win.__import(url(options.main.module));
        m[options.main.fn]();
      }
      // let synchronous output, first frames and errors of the first async steps arrive
      await new Promise(resolve => setTimeout(resolve, 50));
    } catch (e: any) {
      active.errors.unshift(String(e?.stack ?? e));
    } finally {
      this._active = null;
    }
    return active.errors[0];
  }

  /** The session's Python (pyjs), started on first use; a failed start is tried again next time. */
  python(): Promise<any> {
    if (!this._python) {
      this._python = (async () => {
        const win = await this._window;
        const { initializePyjsRuntime } = await win.__import(this._imports().pyjs ?? PYJS_URL);
        return initializePyjsRuntime({});
      })();
      this._python.catch(() => (this._python = undefined));
    }
    return this._python;
  }

  /**
   * A %%python cell: run the code (top-level await allowed) like a cell of a Python kernel;
   * resolves with the repr of the last expression's value, or an error.
   */
  async runPython(code: string, output: HTMLElement, log: IRunOptions['log']): Promise<{ text?: string; error?: string }> {
    let py: any;
    try {
      py = await this.python();
    } catch (e: any) {
      return { error: `Python did not start: ${e?.stack ?? e}` };
    }
    const active: IActive = (this._active = { output, log, errors: [] });
    let text: string | undefined;
    try {
      const value = await py.runPythonAsync(code);
      if (value !== undefined && value !== null) {
        const builtins = py.pyimport('builtins');
        text = builtins.repr(value) + '\n';
        builtins.destroy();
        if (typeof value.destroy === 'function') value.destroy();
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    } catch (e: any) {
      active.errors.unshift(String(e?.stack ?? e));
    } finally {
      this._active = null;
    }
    return active.errors.length ? { error: active.errors[0] } : { text };
  }

  /** Run an Aff until it completes (Effect.Aff.runAff_), with its result or error. */
  private async _runAff(aff: unknown, url: (mod: string) => string): Promise<unknown> {
    const win = await this._window;
    const Aff = await win.__import(url('Effect.Aff'));
    const Either = await win.__import(url('Data.Either'));
    return new Promise((resolve, reject) => {
      Aff.runAff_((r: any) => () => (r instanceof Either.Left ? reject(r.value0) : resolve(r.value0)))(aff)();
    });
  }

  /**
   * The URL of a module: core modules from the static output, others as blob URLs with their
   * imports pointing to the linked dependencies. A module whose own JS did not change keeps its
   * URL, so it is not evaluated again (even if a dependency was recompiled since: like a
   * redefinition, code compiled earlier keeps what it was built with).
   */
  private _link(mod: string, modules: Modules, imports: Record<string, string>): string {
    const files = modules[mod];
    if (!files?.['index.js']) return `${this._core}${mod}/index.js`;
    const foreign = files['foreign.js'] === undefined ? undefined : bareImports(files['foreign.js'], imports);
    const source = files['index.js'] + '\0' + (foreign ?? '');
    const known = this._linked.get(mod);
    if (known?.source === source) return known.url;
    const blob = (text: string) => URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));
    const foreignUrl = foreign === undefined ? undefined : blob(foreign);
    const js = files['index.js'].replace(/from "(\.\.?\/[^"]+)"/g, (_, spec: string) => {
      if (spec === './foreign.js') return `from "${foreignUrl}"`;
      const dep = spec.match(/^\.\.\/([^/]+)\/index\.js$/)![1];
      return `from "${this._link(dep, modules, imports)}"`;
    });
    const url = blob(js);
    this._linked.set(mod, { source, url });
    return url;
  }
}

/** Bare specifiers in a foreign module ("p5") resolved with the %install-js mappings. */
function bareImports(js: string, imports: Record<string, string>): string {
  return js.replace(/(\bfrom\s*|\bimport\s*\(?\s*)(["'])([^"'.\/][^"']*)\2/g, (whole, head: string, q: string, spec: string) =>
    imports[spec] ? `${head}${q}${imports[spec]}${q}` : whole);
}
