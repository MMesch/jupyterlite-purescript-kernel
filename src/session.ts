// A PureScript session without Jupyter: the compiler (purs-repl-core.wasm in a worker) and the
// runtime its JS runs in (runtime.ts, a hidden page). The Jupyter kernel (kernel.ts) is one user,
// the library entry point (lib.ts) another. What a cell prints, displays or draws goes to the
// callbacks of IExecuteOptions; the result is ok or an error with a one-line summary.
import { formatCompileError, summarizeCompileError, summarizeRuntimeError } from './errors';
import { callGraph, classDiagram, moduleGraph, type ICoreFn, type IModel } from './model';
import type { IReplResult } from './plugins';
import { recordLabels } from './records';
import { Runtime, type Modules } from './runtime';
import { mapStack } from './sourcemaps';

export const VERSION = '0.15.17';

export interface ISessionOptions {
  /** URL of the directory with worker.js, purs-repl-core.wasm, bundle.json and output/ */
  assetsUrl: string;
  /** files for %load (e.g. JupyterLite's contents); without it %load is an error */
  files?: IFileAccess;
}

/** Reading files, for %load. */
export interface IFileAccess {
  /** a file's text, or undefined if there is no such file */
  read(path: string): Promise<string | undefined>;
  /** 'file', 'directory' or undefined; for a directory also the paths of its entries */
  stat(path: string): Promise<{ type: 'file' | 'directory'; entries: string[] } | undefined>;
}

/** A cell as plugins see it (src/plugins.ts adds the notebook's cell id and metadata). */
export interface ICellInput {
  text: string;
  /** name of the input in errors and source maps */
  file: string;
  /** a REPL input, or a module cell */
  kind: 'input' | 'module';
}

export interface IExecuteOptions {
  /** name of the cell in errors and source maps (default cells/cell-N.purs, counting executions) */
  file?: string;
  /** directory %load paths are relative to */
  cwd?: string;
  /** text the cell prints: compiler messages, console.log, Debug.spy */
  log?(text: string, stream: 'stdout' | 'stderr'): void;
  /** rich output by MIME type ('text/vnd.mermaid' for %model, 'application/json', ...) */
  display?(data: Record<string, unknown>): void;
  /** the element code draws into (Kernel.Output.element); asked for only when the cell may show
   *  something. Without it such code draws into a detached element. */
  output?(): Promise<HTMLElement>;
  /** a status line updated in place (%install progress); finish gives its last text */
  progress?: { update(text: string): void; finish(text: string): void };
  /** before a cell compiles: an error message refuses it */
  before?(cell: ICellInput): Promise<string | undefined>;
  /** after a cell compiled and ran (also when it failed: check result.ok) */
  after?(cell: ICellInput, result: IReplResult): Promise<void>;
  /** ask the compiler for the cell's dependency analysis (result.deps, for after) */
  deps?: boolean;
}

export type ExecuteResult =
  | { status: 'ok' }
  | { status: 'error'; ename: string; evalue: string; traceback: string[] };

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

function join(dir: string, path: string): string {
  const parts: string[] = [];
  for (const p of `${dir}/${path}`.split('/')) {
    if (!p || p === '.') continue;
    if (p === '..') parts.pop(); else parts.push(p);
  }
  return parts.join('/');
}

const basename = (path: string, ext = '') => {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return ext && name.endsWith(ext) ? name.slice(0, -ext.length) : name;
};

const OK: ExecuteResult = { status: 'ok' };
const error = (ename: string, evalue: string, traceback = [evalue]): ExecuteResult =>
  ({ status: 'error', ename, evalue, traceback });

export class Session {
  /** resolves when the compiler is ready (cells wait for it anyway) */
  readonly ready: Promise<void>;
  private _assetsUrl: string;
  private _files: IFileAccess | undefined;
  private _worker: Worker;
  private _pending = new Map<number, { resolve: (r: any) => void; progress?: (p: IProgress) => void }>();
  private _nextId = 0;
  private _count = 0;
  /** npm names in foreign modules → ES module URLs (%install-js) */
  private _imports: Record<string, string> = {};
  /** emitted JS of installed packages and module cells (not in the static core output) */
  private _installed: Modules = {};
  private _moduleJs: Modules = {};
  /** emitted JS of the cell modules (PSCI.CellN) and the last expression ($PSCI) */
  private _cellJs: Modules = {};
  private _runtime: Runtime;
  /** module cells and their foreign JS, by module name */
  private _moduleSrc: Record<string, string> = {};
  private _foreign: Record<string, string> = {};
  private _disposed = false;

  constructor(options: ISessionOptions) {
    this._assetsUrl = options.assetsUrl;
    this._files = options.files;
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
    this.ready = this.call({ type: 'init' }).then(r => {
      if (!r.ok) throw new Error(`PureScript compiler failed to start: ${r.log}`);
    });
    this._runtime = new Runtime(new URL('output/', this._assetsUrl).href, () => this._imports);
  }

  /** A request to the compiler worker (assets-src/worker.js). */
  call(msg: object, progress?: (p: IProgress) => void): Promise<any> {
    return new Promise(resolve => {
      const id = this._nextId++;
      this._pending.set(id, { resolve, progress });
      this._worker.postMessage({ id, ...msg });
    });
  }

  get isDisposed(): boolean {
    return this._disposed;
  }

  /** Stop the compiler and the runtime (and everything running in it). */
  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._worker.terminate();
    this._runtime.dispose();
  }

  /**
   * Run a cell: PureScript (imports, declarations, an expression, `x <- action`, purs repl
   * directives like `:type`), a module cell (`module X where ...`) or a magic (%install,
   * %install-js, %%js, %load, %model, %%python, %install-python, %reset).
   */
  async execute(code: string, options: IExecuteOptions = {}): Promise<ExecuteResult> {
    await this.ready;
    this._count++;
    const o = { ...options, file: options.file ?? `cells/cell-${this._count}.purs` };
    const firstLine = code.split('\n', 1)[0].trim();
    const rest = code.slice(code.indexOf('\n') + 1);
    const args = firstLine.split(/\s+/).slice(1);

    if (firstLine === '%reset') return this._input(':clear', o);
    if (/^%load(\s|$)/.test(firstLine)) return this._load(args, o);
    if (/^%model(\s|$)/.test(firstLine)) return this._model(args, o);
    if (/^%install(\s|$)/.test(firstLine)) return this._install(args, o);
    if (firstLine === '%%python') return this._python(rest, o);
    if (/^%install-python(\s|$)/.test(firstLine)) return this._installPython(args, o);
    let m = firstLine.match(/^%install-js\s+(\S+)\s+(\S+)$/);
    if (m) {
      this.installJs(m[1], m[2]);
      o.log?.(`"${m[1]}" -> ${m[2]}\n`, 'stdout');
      return OK;
    }
    m = firstLine.match(/^%%js(?:\s+([A-Z][\w.]*))?$/);
    if (m) {
      if (!m[1]) return error('UsageError', 'usage: %%js MODULE (the module whose foreign imports this cell implements)');
      this._foreign[m[1]] = rest;
      if (this._moduleSrc[m[1]] !== undefined) return this._module(m[1], this._moduleSrc[m[1]], o);
      o.log?.(`JavaScript for module ${m[1]} saved; it is used when a cell defines \`module ${m[1]} where\`.\n`, 'stdout');
      return OK;
    }
    if (firstLine.startsWith('%')) return error('UnknownMagic', `Unknown magic ${firstLine.split(/\s/)[0]}`);
    // a module cell: the first line that is not blank or a comment starts with `module X`
    const head = code.split('\n').find(l => l.trim() && !/^\s*--/.test(l)) ?? '';
    m = head.match(/^module\s+([A-Z][\w.]*)/);
    if (m) return this._module(m[1], code, o);
    return this._input(code, o);
  }

  /** `import x from "NAME"` in foreign modules loads the ES module at url. */
  installJs(name: string, url: string): void {
    this._imports[name] = url;
  }

  /** Completions for a line up to the cursor: [start in the line, matches]. */
  async complete(line: string): Promise<{ start: number; matches: string[] }> {
    await this.ready;
    // record fields: `person.na` (a lowercase name, so not a module) completes from its type
    const access = line.match(/(?:^|[^\w'.])([a-z_][\w']*(?:\.[a-z_][\w']*)*)\.([a-z_][\w']*)?$/);
    if (access) {
      const r = await this.call({ type: 'input', text: `:type ${access[1]}` });
      const labels = r.ok && r.output ? recordLabels(r.output) : [];
      const prefix = access[2] ?? '';
      if (labels.length) return { start: line.length - prefix.length, matches: labels.filter(l => l.startsWith(prefix)) };
    }
    const r = await this.call({ type: 'complete', text: line });
    if (!r.ok || !r.completions) return { start: line.length, matches: [] };
    return { start: r.completions.start, matches: r.completions.matches };
  }

  /** The type of a name (`name :: type`), or the kind of a type; undefined if it is neither. */
  async inspect(name: string): Promise<string | undefined> {
    await this.ready;
    for (const directive of [':type', ':kind']) {
      const r = await this.call({ type: 'input', text: `${directive} ${name}` });
      if (r.ok && r.output?.trim()) return `${name} ${directive === ':type' ? '::' : 'kind:'} ${r.output.trim()}`;
    }
    return undefined;
  }

  private async _input(text: string, o: IExecuteOptions & { file: string }): Promise<ExecuteResult> {
    const cell: ICellInput = { text, file: o.file, kind: 'input' };
    const refused = await o.before?.(cell);
    if (refused) return error('Refused', refused);
    const r: IReplResult = await this.call({ type: 'input', text, file: o.file, deps: !!o.deps });
    if (r.output) o.log?.(r.output, 'stdout');
    const result = !r.ok ? this._compileError(r.errors ?? r.log ?? 'error')
      : r.steps?.length || r.main ? await this._run(r, o)
      : OK;
    await o.after?.(cell, r);
    return result;
  }

  private async _module(name: string, purs: string, o: IExecuteOptions): Promise<ExecuteResult> {
    const cell: ICellInput = { text: purs, file: `user/${name}.purs`, kind: 'module' };
    const refused = await o.before?.(cell);
    if (refused) return error('Refused', refused);
    const r = await this._compileModule(name, purs);
    await o.after?.(cell, r);
    if (!r.ok) return this._compileError(r.errors ?? r.log ?? 'error');
    // e.g. names the session no longer imports because the module stopped exporting them
    o.log?.(`module ${name} compiled\n${r.output ?? ''}`, 'stdout');
    return OK;
  }

  /** Compile a module (with its foreign JS, if any) and keep its JS for runs. */
  private async _compileModule(name: string, purs: string, file?: string): Promise<IReplResult> {
    this._moduleSrc[name] = purs;
    const r: IReplResult = await this.call({ type: 'module', name, purs, js: this._foreign[name], file });
    if (r.ok) Object.assign(this._moduleJs, r.js ?? {});
    return r;
  }

  /**
   * %load: modules from files. A Foo.purs file is compiled with Foo.js next to it as its foreign
   * module (the purs/spago convention); a directory loads all .purs files in it (recursively).
   * Modules are compiled in rounds until no more succeed, so they may import each other in any
   * order.
   */
  private async _load(args: string[], o: IExecuteOptions): Promise<ExecuteResult> {
    const files = this._files;
    if (!args.length) return error('UsageError', 'usage: %load PATH ... (a .purs file or a directory)');
    if (!files) return error('LoadError', 'no file access in this session');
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
      const problem = await collect(join(o.cwd ?? '', arg));
      if (problem) return error('LoadError', problem);
    }
    if (!purs.length) return error('LoadError', `no .purs files in ${args.join(' ')}`);

    const cell: ICellInput = { text: args.join(' '), file: purs[0], kind: 'module' };
    const refused = await o.before?.(cell);
    if (refused) return error('Refused', refused);
    // read everything first: module name from "module X where", foreign module next to it
    const pending: { path: string; name: string; text: string }[] = [];
    for (const path of purs) {
      const text = (await files.read(path)) ?? '';
      const name = text.match(/^module\s+([A-Z][\w.]*)/m)?.[1];
      if (!name) return error('LoadError', `${path}: no "module ... where" header`);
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
          const js = this._foreign[m.name] !== undefined ? ` with ${basename(m.path, '.purs')}.js` : '';
          loaded.push(`${m.path} (module ${m.name}${js})`);
        } else {
          errors.set(m.path, r.errors ?? r.log ?? 'error');
        }
      }
      if (errors.size === pending.length) break;  // no progress: the rest really fails
    }
    await o.after?.(cell, { ok: !pending.length });
    if (loaded.length) o.log?.(loaded.map(l => `loaded ${l}\n`).join(''), 'stdout');
    if (pending.length) return this._compileError([...errors].map(([path, e]) => `${path}:\n${e}`).join('\n\n'));
    return OK;
  }

  /** The structure of the module cells, %load files and the session's definitions (src/model.ts). */
  async model(): Promise<IModel> {
    await this.ready;
    const r: IReplResult & { model?: IModel } = await this.call({ type: 'model', modules: Object.keys(this._moduleSrc) });
    if (!r.ok || !r.model) throw new Error(r.errors ?? r.log ?? 'no model');
    return r.model;
  }

  /** The compiler's CoreFn of the module cells, %load files and cell modules, by module name. */
  async coreFn(): Promise<Record<string, ICoreFn>> {
    const files: Record<string, string> = (await this.call({ type: 'corefn', modules: Object.keys(this._moduleSrc) })).files ?? {};
    const corefns: Record<string, ICoreFn> = {};
    for (const [name, text] of Object.entries(files)) corefns[name] = JSON.parse(text);
    return corefns;
  }

  /**
   * %model: `%model [Module ...]` a class diagram, `%model modules` the imports, `%model calls
   * [fn]` the call graph, `%model json` the data.
   */
  private async _model(args: string[], o: IExecuteOptions): Promise<ExecuteResult> {
    let model: IModel;
    try {
      model = await this.model();
    } catch (e: any) {
      return error('ModelError', String(e?.message ?? e));
    }
    if (!model.modules.length) {
      o.log?.('nothing to show yet: define something, or load a module (%load, module cells)\n', 'stdout');
      return OK;
    }
    if (args[0] === 'json') {
      o.display?.({ 'application/json': model, 'text/plain': JSON.stringify(model, null, 2) });
      return OK;
    }
    let diagram: string;
    if (args[0] === 'calls') {
      try {
        diagram = callGraph(model, await this.coreFn(), args[1]);
      } catch (e: any) {
        return error('UsageError', String(e?.message ?? e));
      }
    } else {
      const known = model.modules.map(m => m.name);
      const unknown = args[0] === 'modules' ? [] : args.filter(a => !known.includes(a));
      if (unknown.length) return error('UsageError', `unknown module ${unknown.join(', ')}; there are: ${known.join(', ')}`);
      diagram = args[0] === 'modules' ? moduleGraph(model) : classDiagram(model, args);
    }
    o.display?.({ 'text/vnd.mermaid': diagram, 'text/plain': diagram });
    return OK;
  }

  /** %install: fetch packages from the registry and compile them on top of the core set. */
  private async _install(names: string[], o: IExecuteOptions): Promise<ExecuteResult> {
    if (!names.length) return error('UsageError', 'usage: %install PACKAGE ...');
    const t0 = performance.now();
    const show = (p: IProgress) => o.progress?.update(progressText(p));
    const fetched: IReplResult = await this.call({ type: 'install', packages: names }, show);
    if (!fetched.ok) {
      o.progress?.finish('download failed');
      return error('InstallError', fetched.log ?? 'error');
    }
    if (fetched.log) o.log?.(fetched.log + '\n', 'stdout');
    if (!fetched.installed?.length) return OK;
    let compiled = 0;
    const r: IReplResult = await this.call({ type: 'load' }, p => {
      compiled = Math.max(compiled, p.done);
      show(p);
    });
    if (!r.ok) {
      o.progress?.finish('compile failed');
      await this.call({ type: 'rollback' });
      return error('InstallError', r.errors ?? r.log ?? 'error');
    }
    o.progress?.finish(`${bar(1, 1)} done: ${fetched.installed.length} package(s)` +
      (compiled ? `, ${compiled} module(s) compiled` : ''));
    await this.call({ type: 'commit' });
    this._installed = r.js ?? {};
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    o.log?.(`installed ${fetched.installed.join(', ')} in ${secs} s\n`, 'stdout');
    return OK;
  }

  /** Evaluate the input's new cell modules and run its expression, if any. */
  private async _run(r: IReplResult, o: IExecuteOptions): Promise<ExecuteResult> {
    Object.assign(this._cellJs, r.js ?? {});
    const modules = { ...this._installed, ...this._moduleJs, ...this._cellJs };
    // definitions alone show nothing (Kernel.Output.element gets a detached element there);
    // expressions and actions (x <- action) may
    const steps = r.steps ?? [];
    const shows = !!r.main || steps.some(step => 'bind' in step);
    const output = shows && o.output ? await o.output() : document.createElement('div');
    const failed = await this._runtime.run({
      modules,
      imports: this._imports,
      steps,
      main: r.main ? { module: '$PSCI', fn: r.main } : undefined,
      output,
      log: (text, name) => o.log?.(text, name)
    });
    return failed ? this._runtimeError('RuntimeError', mapStack(failed, modules)) : OK;
  }

  /** %%python: a cell in the session's Python (started on first use). */
  private async _python(code: string, o: IExecuteOptions): Promise<ExecuteResult> {
    const output = o.output ? await o.output() : document.createElement('div');
    const r = await this._runtime.runPython(code, output, (text, name) => o.log?.(text, name));
    if (r.error) return this._runtimeError('PythonError', r.error);
    if (r.text) o.log?.(r.text, 'stdout');
    return OK;
  }

  /** %install-python: packages from emscripten-forge into the session's Python. */
  private async _installPython(packages: string[], o: IExecuteOptions): Promise<ExecuteResult> {
    if (!packages.length) return error('UsageError', 'usage: %install-python PACKAGE ...');
    const t0 = performance.now();
    try {
      const py = await this._runtime.python();
      await py.installPackages(packages);
    } catch (e: any) {
      return error('InstallError', String(e?.message ?? e));
    }
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    o.log?.(`installed ${packages.join(', ')} (Python) in ${secs} s\n`, 'stdout');
    return OK;
  }

  /** A runtime error: a one-line summary (e.g. "Error: too big") as evalue, the stack below. */
  private _runtimeError(ename: string, text: string): ExecuteResult {
    return error(ename, summarizeRuntimeError(text), [text]);
  }

  /** A compile error: a one-line summary as evalue, the rewritten message as traceback. */
  private _compileError(text: string): ExecuteResult {
    return error('CompileError', summarizeCompileError(text), [formatCompileError(text)]);
  }
}
