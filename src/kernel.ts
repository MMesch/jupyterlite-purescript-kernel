// The PureScript kernel: cells go to purs-repl-core.wasm (purs repl's core, kept alive in a
// worker); the JS it emits runs in the session's runtime (runtime.ts), where each definition
// cell's module is evaluated once; expressions draw into their cell's output (runner.ts).
import type { KernelMessage } from '@jupyterlab/services';
import { PathExt } from '@jupyterlab/coreutils';
import { BaseKernel, type IKernel } from '@jupyterlite/services';

import { formatCompileError, summarizeCompileError, summarizeRuntimeError } from './errors';
import { recordLabels } from './records';
import { callGraph, classDiagram, moduleGraph, type ICoreFn, type IModel } from './model';
import type { IInputContext, IKernelHost, IKernelPlugin, IReplResult, KernelPluginFactory } from './plugins';
import { RUN_MIME, mapStack, runs } from './runner';
import { Runtime, type Modules } from './runtime';

export interface IPureScriptKernelOptions extends IKernel.IOptions {
  /** URL of the directory with worker.js, purs-repl-core.wasm, bundle.json and output/ */
  assetsUrl: string;
  /** optional features (src/plugins.ts) */
  plugins?: KernelPluginFactory[];
  /** JupyterLite's file storage, for %load */
  files?: IFileAccess;
}

/** Reading the notebook's files (JupyterLite contents), for %load. */
export interface IFileAccess {
  /** a file's text, or undefined if there is no such file */
  read(path: string): Promise<string | undefined>;
  /** 'file', 'directory' or undefined; for a directory also the paths of its entries */
  stat(path: string): Promise<{ type: 'file' | 'directory'; entries: string[] } | undefined>;
}

const VERSION = '0.15.17';

/** Progress of %install from the worker: downloads, then make (one message per module). */
interface IProgress {
  phase: 'fetch' | 'compile';
  done: number;
  total: number;
  bytes?: number;
  module?: string;
}

function bar(done: number, total: number, width = 24): string {
  const full = total > 0 ? Math.round((width * Math.min(done, total)) / total) : 0;
  return '█'.repeat(full) + '░'.repeat(width - full);
}

function progressText(p: IProgress): string {
  if (p.phase === 'fetch') {
    const kib = ((p.bytes ?? 0) / 1024).toFixed(0);
    return `${bar(p.done, p.total)} downloading ${p.done}/${p.total} package(s), ${kib} KiB`;
  }
  return `${bar(p.done, p.total)} compiling ${p.done}/${p.total} ${p.module ?? ''}`;
}

const HELP = `PureScript kernel (purs ${VERSION} compiled to WebAssembly)

Cells work like \`purs repl\`: imports and declarations are kept, an expression is evaluated
(Effect values are run, other values are shown with Show). purs repl's directives work too:
  :type EXPR   :kind TYPE   :browse MODULE   :show import   :show loaded   :clear

Values are computed once: a cell's definitions are evaluated when it runs and reused by later
cells (also state, e.g. a Ref). A redefinition is used from then on; code defined earlier keeps
what it was built with (like ghci). \`x <- action\` runs an Effect (or an Aff, until it
completes) and keeps its result as x. Code that shows something (DOM, p5, Halogen) draws into
the cell's output: \`import Kernel.Output (element, onCleanup)\`, then \`el <- element\` when the
cell starts; \`onCleanup stop\` runs stop when the output goes away (e.g. the cell runs again).

Module cells: a cell starting with \`module Name where\` is compiled as a module; import it
in other cells. Its JavaScript (for \`foreign import\`s) goes into a cell starting with
\`%%js Name\` (ES module syntax, \`export const ...\`).

Magics (first line of a cell):
  %install PKG ...      install packages (and dependencies) from the package set
  %install-js NAME URL  make \`import ... from "NAME"\` in %%js cells load URL (an ES module)
  %%js NAME             the rest of the cell is the foreign module of module NAME
  %load PATH ...        compile modules from files (Foo.purs, with Foo.js next to it as its
                        foreign module); a directory loads all .purs files in it
  %%python              the rest of the cell is Python (pyjs: CPython from emscripten-forge),
                        run in the session's Python; Kernel.Python reaches the same one
  %install-python PKG   install Python packages from emscripten-forge (e.g. numpy)
  %model [Module ...]   class diagram of the module cells, %load files and the notebook's
                        definitions; %model modules: their imports; %model calls [fn]: which
                        function calls which (from fn); %model json: as data
  %reset                forget imports and declarations (= :clear)
  %deps on|off          show what each cell uses and what uses it (also effects through
                        shared handles like a Ref), and a graph in the side panel
  %reactive on|off      reactive notebook: changing a cell re-runs the cells depending on it
  %help                 this text
`;

export class PureScriptKernel extends BaseKernel implements IKernelHost {
  private _assetsUrl: string;
  private _worker: Worker;
  private _ready: Promise<void>;
  private _pending = new Map<number, { resolve: (r: any) => void; progress?: (p: IProgress) => void }>();
  private _nextId = 0;
  private _imports: Record<string, string> = {};
  /** emitted JS of installed packages and module cells (not in the static core output) */
  private _installed: Modules = {};
  private _moduleJs: Modules = {};
  /** emitted JS of the notebook's cell modules (PSCI.CellN) and the last expression ($PSCI) */
  private _cellJs: Modules = {};
  /** where compiled cells run (one hidden page per session) */
  private _runtime: Runtime;
  /** module cells and their foreign JS, by module name */
  private _moduleSrc: Record<string, string> = {};
  private _foreign: Record<string, string> = {};
  private _plugins: IKernelPlugin[];
  private _files: IFileAccess | undefined;
  /** open comms (from the frontend) and the plugin each one belongs to */
  private _comms = new Map<string, IKernelPlugin>();

  constructor(options: IPureScriptKernelOptions) {
    super(options);
    this._assetsUrl = options.assetsUrl;
    this._worker = new Worker(new URL('worker.js', this._assetsUrl), { type: 'module' });
    this._worker.onmessage = ({ data }) => {
      const pending = this._pending.get(data.id);
      if (data.progress) {
        pending?.progress?.(data.progress);
        return;
      }
      pending?.resolve(data);
      this._pending.delete(data.id);
    };
    this._ready = this._call({ type: 'init' }).then(r => {
      if (!r.ok) throw new Error(`PureScript compiler failed to start: ${r.log}`);
    });
    this._runtime = new Runtime(new URL('output/', this._assetsUrl).href, () => this._imports);
    this._plugins = (options.plugins ?? []).map(create => create(this));
    this._files = options.files;
  }

  // IKernelHost
  call(msg: object): Promise<any> {
    return this._call(msg);
  }

  sendComm(commId: string, data: object): void {
    this.handleComm('comm_msg', { comm_id: commId, data } as any, {}, [], this.parentHeader);
  }

  get ready(): Promise<void> {
    return this._ready;
  }

  dispose(): void {
    if (this.isDisposed) return;
    this._worker.terminate();
    this._runtime.dispose();
    super.dispose();
  }

  private _call(msg: object, progress?: (p: IProgress) => void): Promise<any> {
    return new Promise(resolve => {
      const id = this._nextId++;
      this._pending.set(id, { resolve, progress });
      this._worker.postMessage({ id, ...msg });
    });
  }

  /**
   * A line in the cell's output that is updated in place (update_display_data), e.g. a progress
   * bar; shown with the first update, at most every 150 ms (the last text always).
   */
  private _liveLine(): { update(text: string): void; finish(text: string): void } {
    const display_id = `purescript-progress-${Math.random().toString(36).slice(2)}`;
    let shown = false;
    let last = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let latest = '';
    const send = () => {
      timer = undefined;
      last = performance.now();
      const content = { data: { 'text/plain': latest }, metadata: {}, transient: { display_id } };
      if (shown) this.updateDisplayData(content);
      else this.displayData(content);
      shown = true;
    };
    return {
      update: (text: string) => {
        latest = text;
        if (timer) return;
        const wait = 150 - (performance.now() - last);
        if (wait <= 0) send();
        else timer = setTimeout(send, wait);
      },
      finish: (text: string) => {
        if (!shown && !timer) return;  // nothing was shown: no need for a final state
        if (timer) clearTimeout(timer);
        latest = text;
        send();
      }
    };
  }

  async kernelInfoRequest(): Promise<KernelMessage.IInfoReplyMsg['content']> {
    return {
      implementation: 'lite-fp-purescript',
      implementation_version: '0.2.0',
      language_info: {
        name: 'purescript',
        version: VERSION,
        mimetype: 'text/x-purescript',
        file_extension: '.purs',
        codemirror_mode: 'haskell'
      },
      protocol_version: '5.3',
      status: 'ok',
      banner: `PureScript ${VERSION} (purs repl compiled to WebAssembly). %help for help.`,
      help_links: [{ text: 'PureScript', url: 'https://www.purescript.org/' }]
    };
  }

  async executeRequest(
    content: KernelMessage.IExecuteRequestMsg['content']
  ): Promise<KernelMessage.IExecuteReplyMsg['content']> {
    await this._ready;
    const code = content.code;
    const firstLine = code.split('\n', 1)[0].trim();

    for (const plugin of this._plugins) {
      const r = await plugin.magic?.(firstLine);
      if (r) return r.error ? this._error('MagicError', r.error) : this._text(r.text ?? '');
    }
    if (firstLine === '%help') return this._text(HELP);
    if (firstLine === '%reset') return this._input(':clear');
    if (/^%load(\s|$)/.test(firstLine)) return this._load(firstLine.split(/\s+/).slice(1));
    if (/^%model(\s|$)/.test(firstLine)) return this._model(firstLine.split(/\s+/).slice(1));
    if (/^%install(\s|$)/.test(firstLine)) return this._install(firstLine.split(/\s+/).slice(1));
    if (firstLine === '%%python') return this._python(code.slice(code.indexOf('\n') + 1));
    if (/^%install-python(\s|$)/.test(firstLine)) return this._installPython(firstLine.split(/\s+/).slice(1));
    let m = firstLine.match(/^%install-js\s+(\S+)\s+(\S+)$/);
    if (m) {
      this._imports[m[1]] = m[2];
      return this._text(`"${m[1]}" -> ${m[2]}\n`);
    }
    m = firstLine.match(/^%%js(?:\s+([A-Z][\w.]*))?$/);
    if (m) {
      if (!m[1]) {
        return this._error('UsageError', 'usage: %%js MODULE (the module whose foreign imports this cell implements)');
      }
      this._foreign[m[1]] = code.slice(code.indexOf('\n') + 1);
      if (this._moduleSrc[m[1]] !== undefined) return this._module(m[1], this._moduleSrc[m[1]]);
      return this._text(`JavaScript for module ${m[1]} saved; it is used when a cell defines \`module ${m[1]} where\`.\n`);
    }
    if (firstLine.startsWith('%')) {
      return this._error('UnknownMagic', `Unknown magic ${firstLine.split(/\s/)[0]}; try %help`);
    }
    // a module cell: the first line that is not blank or a comment starts with `module X`
    const head = code.split('\n').find(l => l.trim() && !/^\s*--/.test(l)) ?? '';
    m = head.match(/^module\s+([A-Z][\w.]*)/);
    if (m) return this._module(m[1], code);
    return this._input(code);
  }

  /** The cell being executed, for plugins. */
  private _context(text: string, file: string, kind: IInputContext['kind']): IInputContext {
    const metadata = (this.parent?.metadata ?? {}) as Record<string, unknown>;
    const cellId = typeof metadata.cellId === 'string' ? metadata.cellId : undefined;
    return { cellId, metadata, text, file, kind };
  }

  /** Run plugins' beforeInput hooks; an error message refuses the cell. */
  private async _before(ctx: IInputContext): Promise<string | undefined> {
    for (const plugin of this._plugins) {
      const error = await plugin.beforeInput?.(ctx);
      if (error) return error;
    }
    return undefined;
  }

  private async _after(ctx: IInputContext, r: IReplResult): Promise<void> {
    for (const plugin of this._plugins) await plugin.afterInput?.(ctx, r);
  }

  private async _input(text: string): Promise<KernelMessage.IExecuteReplyMsg['content']> {
    // the cell's name in compile errors, source maps and mapped runtime errors
    const file = `cells/cell-${this.executionCount}.purs`;
    const ctx = this._context(text, file, 'input');
    const refused = await this._before(ctx);
    if (refused) return this._error('Refused', refused);
    const deps = this._plugins.some(p => p.wantsDeps);
    const r: IReplResult = await this._call({ type: 'input', text, file, deps });
    if (r.output) this.stream({ name: 'stdout', text: r.output });
    const reply = !r.ok ? this._compileError(r.errors ?? r.log ?? 'error')
      : r.steps?.length || r.main ? await this._run(r)
      : this._ok();
    await this._after(ctx, r);
    return reply;
  }

  private async _module(name: string, purs: string): Promise<KernelMessage.IExecuteReplyMsg['content']> {
    const ctx = this._context(purs, `user/${name}.purs`, 'module');
    const refused = await this._before(ctx);
    if (refused) return this._error('Refused', refused);
    const r = await this._compileModule(name, purs);
    await this._after(ctx, r);
    if (!r.ok) return this._compileError(r.errors ?? r.log ?? 'error');
    // e.g. names the session no longer imports because the module stopped exporting them
    return this._text(`module ${name} compiled\n${r.output ?? ''}`);
  }

  /** Compile a module (with its foreign JS, if any) and keep its JS for runs. */
  private async _compileModule(name: string, purs: string, file?: string): Promise<IReplResult> {
    this._moduleSrc[name] = purs;
    const r: IReplResult = await this._call({ type: 'module', name, purs, js: this._foreign[name], file });
    if (r.ok) Object.assign(this._moduleJs, r.js ?? {});
    return r;
  }

  /**
   * %load: modules from the notebook's files. A Foo.purs file is compiled with Foo.js next to it
   * as its foreign module (the purs/spago convention); a directory loads all .purs files in it
   * (recursively). Modules are compiled in rounds until no more succeed, so they may import
   * each other in any order.
   */
  private async _load(args: string[]): Promise<KernelMessage.IExecuteReplyMsg['content']> {
    const files = this._files;
    if (!args.length) return this._error('UsageError', 'usage: %load PATH ... (a .purs file or a directory)');
    if (!files) return this._error('LoadError', 'no file access in this kernel');
    const purs: string[] = [];
    const collect = async (path: string): Promise<string | undefined> => {
      const info = await files.stat(path);
      if (!info) return `${path}: no such file or directory`;
      if (info.type === 'file') {
        if (!path.endsWith('.purs')) return `${path}: not a .purs file`;
        purs.push(path);
      } else {
        for (const entry of info.entries) {
          if (entry.endsWith('.purs') || (await files.stat(entry))?.type === 'directory') await collect(entry);
        }
      }
      return undefined;
    };
    for (const arg of args) {
      const problem = await collect(PathExt.join(this.location, arg));
      if (problem) return this._error('LoadError', problem);
    }
    if (!purs.length) return this._error('LoadError', `no .purs files in ${args.join(' ')}`);

    const ctx = this._context(args.join(' '), purs[0], 'module');
    const refused = await this._before(ctx);
    if (refused) return this._error('Refused', refused);
    // read everything first: module name from "module X where", foreign module next to it
    const pending: { path: string; name: string; text: string }[] = [];
    for (const path of purs) {
      const text = (await files.read(path)) ?? '';
      const name = text.match(/^module\s+([A-Z][\w.]*)/m)?.[1];
      if (!name) return this._error('LoadError', `${path}: no "module ... where" header`);
      const js = await files.read(path.replace(/\.purs$/, '.js'));
      if (js !== undefined) this._foreign[name] = js; else delete this._foreign[name];
      pending.push({ path, name, text });
    }
    const loaded: string[] = [];
    let errors = new Map<string, string>();
    while (pending.length) {
      errors = new Map();
      for (const m of [...pending]) {
        const r = await this._compileModule(m.name, m.text, `files/${m.path}`);
        if (r.ok) {
          pending.splice(pending.indexOf(m), 1);
          const js = this._foreign[m.name] !== undefined ? ` with ${PathExt.basename(m.path, '.purs')}.js` : '';
          loaded.push(`${m.path} (module ${m.name}${js})`);
        } else {
          errors.set(m.path, r.errors ?? r.log ?? 'error');
        }
      }
      if (errors.size === pending.length) break;  // no progress: the rest really fails
    }
    await this._after(ctx, { ok: !pending.length });
    if (loaded.length) this.stream({ name: 'stdout', text: loaded.map(l => `loaded ${l}\n`).join('') });
    if (pending.length) {
      return this._compileError([...errors].map(([path, e]) => `${path}:\n${e}`).join('\n\n'));
    }
    return this._ok();
  }

  /**
   * %model: the structure of the module cells, %load files and the notebook's own definitions
   * (module "Notebook"): `%model [Module ...]` a class diagram, `%model modules` the imports,
   * `%model calls [fn]` the call graph (from the compiler's CoreFn), `%model json` the data
   * (src/model.ts).
   */
  private async _model(args: string[]): Promise<KernelMessage.IExecuteReplyMsg['content']> {
    const r: IReplResult & { model?: IModel } = await this._call({ type: 'model', modules: Object.keys(this._moduleSrc) });
    if (!r.ok || !r.model) return this._error('ModelError', r.errors ?? r.log ?? 'no model');
    const model = r.model;
    if (!model.modules.length) return this._text('nothing to show yet: define something, or load a module (%load, module cells)\n');
    if (args[0] === 'json') {
      this.displayData({ data: { 'application/json': model as any, 'text/plain': JSON.stringify(model, null, 2) }, metadata: {}, transient: {} });
      return this._ok();
    }
    if (args[0] === 'calls') {
      const files: Record<string, string> = (await this._call({ type: 'corefn', modules: Object.keys(this._moduleSrc) })).files ?? {};
      const corefns: Record<string, ICoreFn> = {};
      for (const [name, text] of Object.entries(files)) corefns[name] = JSON.parse(text);
      let graph: string;
      try {
        graph = callGraph(model, corefns, args[1]);
      } catch (e: any) {
        return this._error('UsageError', String(e?.message ?? e));
      }
      this.displayData({ data: { 'text/vnd.mermaid': graph, 'text/plain': graph }, metadata: {}, transient: {} });
      return this._ok();
    }
    const known = model.modules.map(m => m.name);
    const unknown = args[0] === 'modules' ? [] : args.filter(a => !known.includes(a));
    if (unknown.length) return this._error('UsageError', `unknown module ${unknown.join(', ')}; there are: ${known.join(', ')}`);
    const diagram = args[0] === 'modules' ? moduleGraph(model) : classDiagram(model, args);
    this.displayData({ data: { 'text/vnd.mermaid': diagram, 'text/plain': diagram }, metadata: {}, transient: {} });
    return this._ok();
  }

  /** Fetch packages from the registry and compile them on top of the core set. */
  private async _install(names: string[]): Promise<KernelMessage.IExecuteReplyMsg['content']> {
    if (!names.length) return this._error('UsageError', 'usage: %install PACKAGE ...');
    const t0 = performance.now();
    const line = this._liveLine();
    const show = (p: IProgress) => line.update(progressText(p));
    const fetched: IReplResult = await this._call({ type: 'install', packages: names }, show);
    if (!fetched.ok) {
      line.finish('download failed');
      return this._error('InstallError', fetched.log ?? 'error');
    }
    if (fetched.log) this.stream({ name: 'stdout', text: fetched.log + '\n' });
    if (!fetched.installed?.length) return this._ok();
    let compiled = 0;
    const r: IReplResult = await this._call({ type: 'load' }, p => {
      compiled = Math.max(compiled, p.done);
      show(p);
    });
    if (!r.ok) {
      line.finish('compile failed');
      await this._call({ type: 'rollback' });
      return this._error('InstallError', r.errors ?? r.log ?? 'error');
    }
    line.finish(`${bar(1, 1)} done: ${fetched.installed.length} package(s)` +
      (compiled ? `, ${compiled} module(s) compiled` : ''));
    await this._call({ type: 'commit' });
    this._installed = r.js ?? {};
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    return this._text(`installed ${fetched.installed.join(', ')} in ${secs} s\n`);
  }

  /** Evaluate the input's new cell modules and run its expression, if any. */
  private async _run(r: IReplResult): Promise<KernelMessage.IExecuteReplyMsg['content']> {
    Object.assign(this._cellJs, r.js ?? {});
    const modules = { ...this._installed, ...this._moduleJs, ...this._cellJs };
    // definitions alone show nothing (Kernel.Output.element gets a detached element there);
    // expressions and actions (x <- action) may
    const steps = r.steps ?? [];
    const shows = !!r.main || steps.some(step => 'bind' in step);
    const output = shows ? await this._outputElement() : document.createElement('div');
    const error = await this._runtime.run({
      modules,
      imports: this._imports,
      steps,
      main: r.main ? { module: '$PSCI', fn: r.main } : undefined,
      output,
      log: (text, name) => this.stream({ name, text })
    });
    if (!error) return this._ok();
    return this._runtimeError('RuntimeError', mapStack(error, modules));
  }

  /** A runtime error: a one-line summary (e.g. "Error: too big") as evalue, the stack below. */
  private _runtimeError(ename: string, text: string): KernelMessage.IExecuteReplyMsg['content'] {
    const evalue = summarizeRuntimeError(text);
    this.publishExecuteError({ ename, evalue, traceback: [text] });
    return { status: 'error', execution_count: this.executionCount, ename, evalue, traceback: [text] };
  }

  /** A %%python cell, in the session's Python (started on first use). */
  private async _python(code: string): Promise<KernelMessage.IExecuteReplyMsg['content']> {
    const output = await this._outputElement();
    const r = await this._runtime.runPython(code, output, (text, name) => this.stream({ name, text }));
    if (r.error) return this._runtimeError('PythonError', r.error);
    return r.text ? this._text(r.text) : this._ok();
  }

  /** %install-python: packages from emscripten-forge into the session's Python. */
  private async _installPython(packages: string[]): Promise<KernelMessage.IExecuteReplyMsg['content']> {
    if (!packages.length) return this._error('UsageError', 'usage: %install-python PACKAGE ...');
    const t0 = performance.now();
    try {
      const py = await this._runtime.python();
      await py.installPackages(packages);
    } catch (e: any) {
      return this._error('InstallError', String(e?.message ?? e));
    }
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    return this._text(`installed ${packages.join(', ')} (Python) in ${secs} s\n`);
  }

  /** An element in the cell's output: publish a RUN_MIME output and wait for its renderer. */
  private _outputElement(): Promise<HTMLElement> {
    const runId = `${this.id}-${this.executionCount}-${Math.random().toString(36).slice(2)}`;
    return new Promise(resolve => {
      runs.set(runId, resolve);
      this.displayData({ data: { [RUN_MIME]: { runId }, 'text/plain': '' }, metadata: {}, transient: {} });
      // no renderer picks it up (e.g. a console without ours): run without a visible output
      setTimeout(() => {
        if (runs.delete(runId)) resolve(document.createElement('div'));
      }, 5000);
    });
  }

  private _ok(): KernelMessage.IExecuteReplyMsg['content'] {
    return { status: 'ok', execution_count: this.executionCount, user_expressions: {} };
  }

  private _text(text: string): KernelMessage.IExecuteReplyMsg['content'] {
    this.stream({ name: 'stdout', text });
    return this._ok();
  }

  /** A compile error: a one-line summary as evalue, the rewritten message as traceback. */
  private _compileError(text: string): KernelMessage.IExecuteReplyMsg['content'] {
    const evalue = summarizeCompileError(text);
    const traceback = [formatCompileError(text)];
    this.publishExecuteError({ ename: 'CompileError', evalue, traceback });
    return { status: 'error', execution_count: this.executionCount, ename: 'CompileError', evalue, traceback };
  }

  private _error(ename: string, evalue: string): KernelMessage.IExecuteReplyMsg['content'] {
    this.publishExecuteError({ ename, evalue, traceback: [evalue] });
    return { status: 'error', execution_count: this.executionCount, ename, evalue, traceback: [evalue] };
  }

  /** Tab completion: purs repl's completer for the current line up to the cursor. */
  async completeRequest(
    content: KernelMessage.ICompleteRequestMsg['content']
  ): Promise<KernelMessage.ICompleteReplyMsg['content']> {
    const { code, cursor_pos: cursor } = content;
    const lineStart = code.lastIndexOf('\n', cursor - 1) + 1;
    const empty = { matches: [], cursor_start: cursor, cursor_end: cursor, metadata: {}, status: 'ok' as const };
    if (code.trimStart().startsWith('%')) return empty;
    await this._ready;
    const line = code.slice(lineStart, cursor);
    // record fields: `person.na` (a lowercase name, so not a module) completes from its type
    const access = line.match(/(?:^|[^\w'.])([a-z_][\w']*(?:\.[a-z_][\w']*)*)\.([a-z_][\w']*)?$/);
    if (access) {
      const labels = await this._recordLabels(access[1]);
      const prefix = access[2] ?? '';
      if (labels.length) {
        return { ...empty, matches: labels.filter(l => l.startsWith(prefix)), cursor_start: cursor - prefix.length };
      }
    }
    const r = await this._call({ type: 'complete', text: line });
    if (!r.ok || !r.completions) return empty;
    return { ...empty, matches: r.completions.matches, cursor_start: lineStart + r.completions.start };
  }

  /** The labels of a record-typed expression (`person`, `person.address`); [] if it is no record. */
  private async _recordLabels(expr: string): Promise<string[]> {
    const r = await this._call({ type: 'input', text: `:type ${expr}` });
    return r.ok && r.output ? recordLabels(r.output) : [];
  }

  /** Shift+Tab: the type (or kind) of the name under the cursor. */
  async inspectRequest(
    content: KernelMessage.IInspectRequestMsg['content']
  ): Promise<KernelMessage.IInspectReplyMsg['content']> {
    const notFound = { status: 'ok' as const, found: false, data: {}, metadata: {} };
    const { code, cursor_pos: cursor } = content;
    const ident = /[\w'.]/;
    let start = cursor;
    let end = cursor;
    while (start > 0 && ident.test(code[start - 1])) start--;
    while (end < code.length && ident.test(code[end])) end++;
    const name = code.slice(start, end).replace(/^\.+|\.+$/g, '');
    if (!name || /^\d/.test(name)) return notFound;
    await this._ready;
    for (const directive of [':type', ':kind']) {
      const r = await this._call({ type: 'input', text: `${directive} ${name}` });
      if (r.ok && r.output?.trim()) {
        const sep = directive === ':type' ? '::' : 'kind:';
        return { status: 'ok', found: true, data: { 'text/plain': `${name} ${sep} ${r.output.trim()}` }, metadata: {} };
      }
    }
    return notFound;
  }

  async isCompleteRequest(): Promise<KernelMessage.IIsCompleteReplyMsg['content']> {
    return { status: 'complete' };
  }

  async commInfoRequest(): Promise<KernelMessage.ICommInfoReplyMsg['content']> {
    return { status: 'ok', comms: {} };
  }

  inputReply(): void {}
  // comms: routed to the plugin that owns the target name
  async commOpen(msg: KernelMessage.ICommOpenMsg): Promise<void> {
    const plugin = this._plugins.find(p => p.commTarget === msg.content.target_name);
    if (!plugin) return;
    this._comms.set(msg.content.comm_id, plugin);
    plugin.commOpen?.(msg.content.comm_id, msg.content.data);
  }

  async commMsg(msg: KernelMessage.ICommMsgMsg): Promise<void> {
    this._comms.get(msg.content.comm_id)?.commMsg?.(msg.content.comm_id, msg.content.data);
  }

  async commClose(msg: KernelMessage.ICommCloseMsg): Promise<void> {
    this._comms.get(msg.content.comm_id)?.commClose?.(msg.content.comm_id);
    this._comms.delete(msg.content.comm_id);
  }
}
