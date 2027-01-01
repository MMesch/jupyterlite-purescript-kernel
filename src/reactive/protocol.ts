// jupyterlab-reactive's cell graph protocol (https://github.com/mmesch/jupyterlab-reactive,
// PROTOCOL.md): the notebook opens a comm REACTIVE_TARGET and sends its cells; this plugin reports
// what each cell defines and uses, and jupyterlab-reactive plans the runs and draws the graph.
//
// Facts come from the source first (the REPL core's parse-only analysis: names, imports, instances)
// and again after each run, from the compiled cell (effects, handles). Every name is defined by one
// cell (naming rule `unique`); a cell that would define a name another cell defines is refused here
// too. Reactive mode stays off until `%reactive on` or a notebook saved with a mode. Without
// jupyterlab-reactive, %reactive and %deps say where reactive notebooks come from.
import type { IInputContext, IKernelHost, IKernelPlugin, IReplResult } from '../plugins';

export const REACTIVE_TARGET = 'jupyterlab_reactive';

const REACTIVE_ELSEWHERE =
  'reactive notebooks come from the JupyterLab extension jupyterlab-reactive\n' +
  '(pip install jupyterlab-reactive, in the environment JupyterLab or the JupyterLite site is built from);\n' +
  'with it installed, %reactive on|off switches the mode, and its toolbar shows the cell graph\n';
const DEPS_ELSEWHERE =
  'the dependency view comes from the JupyterLab extension jupyterlab-reactive\n' +
  '(pip install jupyterlab-reactive): Graph and Dependencies in the notebook toolbar\n';
const VERSION = 1;

interface ICellSource {
  id: string;
  kind?: string;
  source?: string;
}

interface IFacts {
  id: string;
  defines: string[];
  uses: string[];
  effectful: boolean;
  handles: string[];
  global: boolean;
  error: string | null;
}

export function reactiveProtocolPlugin(host: IKernelHost): IKernelPlugin {
  return new ReactiveProtocol(host);
}

class ReactiveProtocol implements IKernelPlugin {
  readonly commTarget = REACTIVE_TARGET;
  private _commId: string | undefined;
  private _sources = new Map<string, string>();
  private _order: string[] = [];
  private _facts = new Map<string, IFacts>();

  constructor(private _host: IKernelHost) {}

  /** the REPL core returns its analysis with each input while a notebook listens */
  get wantsDeps(): boolean {
    return !!this._commId;
  }

  async magic(line: string): Promise<{ text?: string; error?: string } | undefined> {
    if (/^%deps\b/.test(line)) {
      return {
        text:
          this._commId
            ? 'the dependency view is jupyterlab-reactive\'s: Graph and Dependencies in the notebook toolbar\n'
            : DEPS_ELSEWHERE
      };
    }
    const m = line.match(/^%reactive(?:\s+(on|off))?$/);
    if (!m) return undefined;
    if (!this._commId) return { text: REACTIVE_ELSEWHERE };
    if (!m[1]) return { text: 'reactive mode: see the toolbar (jupyterlab-reactive)\n' };
    this._send({ type: 'mode', mode: m[1] === 'on' ? 'run' : 'off' });
    return {
      text:
        m[1] === 'on'
          ? 'reactive mode on: running a cell runs what it needs first and the pure cells that depend on it;\n' +
            'Effect cells that depend on it are marked stale\n'
          : 'reactive mode off\n'
    };
  }

  commOpen(commId: string, data: unknown): void {
    this._commId = commId;
    const d = (data ?? {}) as { version?: number; cells?: ICellSource[] };
    if (typeof d.version === 'number' && d.version < VERSION) {
      this._send({ type: 'unsupported', versions: [VERSION] });
      this._commId = undefined;
      return;
    }
    this._send({
      type: 'hello',
      version: VERSION,
      language: 'purescript',
      supplies: 'facts',
      names: 'unique',
      analyses: 'run',
      effects: true,
      handles: true,
      markdown: false,
      reports: false,
      mode: 'off'
    });
    void this._cells(d.cells ?? []);
  }

  commMsg(commId: string, data: unknown): void {
    if (commId !== this._commId) return;
    const msg = (data ?? {}) as { type?: string; cells?: ICellSource[] };
    if (msg.type === 'cells') void this._cells(msg.cells ?? []);
  }

  commClose(commId: string): void {
    if (this._commId === commId) this._commId = undefined;
  }

  async beforeInput(ctx: IInputContext): Promise<string | undefined> {
    if (!this._commId || !ctx.cellId || ctx.kind === 'module') return undefined;
    const mine = await this._analyse(ctx.cellId, ctx.text);
    const taken = mine.defines.filter(n =>
      this._order.some(id => id !== ctx.cellId && this._facts.get(id)?.defines.includes(n))
    );
    if (!taken.length) return undefined;
    return (
      `${taken.join(', ')} ${taken.length > 1 ? 'are' : 'is'} already defined in another cell. ` +
      'In a reactive notebook every name is defined by one cell; remove the other definition first.'
    );
  }

  async afterInput(ctx: IInputContext, result: IReplResult): Promise<void> {
    if (!this._commId || !ctx.cellId || !result.ok) return;
    const d = result.deps;
    const facts: IFacts =
      ctx.kind === 'module'
        ? { id: ctx.cellId, defines: [], uses: [], effectful: true, handles: [], global: true, error: null }
        : {
            id: ctx.cellId,
            defines: d?.defines ?? [],
            uses: d?.uses ?? [],
            effectful: d?.effectful ?? true,
            handles: d?.handles ?? [],
            global: (d?.imports.length ?? 0) > 0 || !!d?.instances,
            error: null
          };
    this._facts.set(ctx.cellId, facts);
    this._sources.set(ctx.cellId, ctx.text);
    this._send({ type: 'facts', cells: [facts] });
  }

  /** the notebook's cells: facts for the new sources; definitions of deleted cells are dropped */
  private async _cells(cells: ICellSource[]): Promise<void> {
    const code = cells.filter(c => c.kind !== 'markdown');
    const ids = new Set(code.map(c => c.id));
    const gone = this._order.filter(id => !ids.has(id));
    this._order = code.map(c => c.id);
    for (const id of gone) {
      const names = this._facts.get(id)?.defines ?? [];
      this._facts.delete(id);
      this._sources.delete(id);
      if (names.length) await this._host.call({ type: 'forget', names });
    }
    const out: IFacts[] = [];
    for (const c of code) {
      const src = c.source ?? '';
      if (this._sources.get(c.id) === src && this._facts.has(c.id)) continue;
      this._sources.set(c.id, src);
      out.push(await this._analyse(c.id, src));
    }
    if (out.length) this._send({ type: 'facts', cells: out });
  }

  /** facts from the source alone (no compile): effects and handles are known after a run */
  private async _analyse(id: string, text: string): Promise<IFacts> {
    const known = this._facts.get(id);
    if (/^\s*(%|:)/.test(text))
      return { id, defines: [], uses: [], effectful: true, handles: [], global: false, error: null };
    const r: IReplResult = await this._host.call({ type: 'analyze', text, file: `cells/${id}.purs` });
    if (!r.ok || !r.deps) {
      const f = { id, defines: [], uses: [], effectful: true, handles: [], global: false, error: r.errors ?? 'parse error' };
      this._facts.set(id, f);
      return f;
    }
    const f: IFacts = {
      id,
      defines: r.deps.defines,
      uses: r.deps.uses,
      // keep what the last run found out, until the cell runs again
      effectful: known?.effectful ?? r.deps.effectful,
      handles: known?.handles ?? r.deps.handles ?? [],
      global: r.deps.imports.length > 0 || r.deps.instances,
      error: null
    };
    this._facts.set(id, f);
    return f;
  }

  private _send(msg: object): void {
    if (this._commId) this._host.sendComm(this._commId, msg);
  }
}
