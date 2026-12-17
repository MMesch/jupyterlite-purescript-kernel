// The runtime of a kernel session: one hidden page in which all compiled cells run, like a
// JavaScript kernel's. A module is evaluated once and stays loaded, so later cells reuse what
// earlier ones computed (each definition cell is a module PSCI.CellN, see repl-core/Main.hs).
// The page is same-origin with the notebook, so cells draw into their output element there
// (Kernel.Output.element); console output and errors go to the running cell.

/** Emitted JS by module: {Module: {'index.js', 'index.js.map'?, 'foreign.js'?}} */
export type Modules = Record<string, Record<string, string | undefined>>;

export interface IRunOptions {
  /** JS of all modules that are not in the static core output */
  modules: Modules;
  /** npm names in foreign modules -> ES module URLs (%install-js) */
  imports: Record<string, string>;
  /** cell modules to evaluate, in order */
  cells: string[];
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

const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<script type="module">window.__import = url => import(url);</script></body></html>`;

export class Runtime {
  private _frame: HTMLIFrameElement;
  private _window: Promise<any>;
  /** linked modules: blob URL, and what it was linked from (a module is linked once per text) */
  private _linked = new Map<string, { source: string; url: string }>();
  private _active: IActive | null = null;
  private _forward = (e: Event) => {
    const win = this._frame.contentWindow as any;
    const Ctor = win?.[e.constructor.name];
    if (Ctor) win.dispatchEvent(new Ctor(e.type, e));
  };

  /** core: base URL of the precompiled core output (…/output/) */
  constructor(private _core: string) {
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
    // Kernel.Output.element (kernel-lib/src/Kernel/Output.js)
    win.__purescriptKernel = { output: () => this._active?.output };
    return win;
  }

  /** Evaluate cell modules and run main; resolves with an error text if something failed. */
  async run(options: IRunOptions): Promise<string | undefined> {
    const win = await this._window;
    const active: IActive = (this._active = { output: options.output, log: options.log, errors: [] });
    try {
      const url = (mod: string) => this._link(mod, options.modules, options.imports);
      for (const cell of options.cells) await win.__import(url(cell));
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
