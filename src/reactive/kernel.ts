// Kernel side of reactive notebooks and of the dependency view (a kernel plugin, see
// src/plugins.ts). Reactive mode is off until `%reactive on` or a notebook saved in reactive mode
// connects; the dependency view (`%deps on`) only shows the graph. While both are off, every hook
// returns right away and the REPL core is not asked for dependency analysis.
//
// The frontend (frontend.ts) opens a comm COMM_TARGET; over it the kernel asks for cells to be
// re-run (pure ones, in dependency order) or marked stale (Effect/Aff ones, deleted inputs), and
// sends the graph for the view.
import type { IInputContext, IKernelHost, IKernelPlugin, IReplResult } from '../plugins';
import { DependencyGraph, type ICellDeps } from './graph';
import { viewEdges } from './view';

export const COMM_TARGET = 'purescript.reactive';
/** execute-request metadata on re-runs the frontend makes for a propagation */
export const PROPAGATE = 'purescriptReactive';

/** Messages from the kernel to the frontend. */
export type ReactiveMessage =
  | { type: 'mode'; enabled: boolean }
  | { type: 'propagate'; run: string[]; stale: string[] }
  | { type: 'view'; on: boolean }
  | { type: 'graph'; cells: (ICellDeps & { id: string })[] };

/** Messages from the frontend to the kernel. */
export type FrontendMessage = { type: 'view'; on: boolean };

const NO_DEPS: ICellDeps = { defines: [], uses: [], imports: [], instances: false, effectful: false, handles: [] };

export function reactiveKernelPlugin(host: IKernelHost): IKernelPlugin {
  return new ReactiveKernel(host);
}

class ReactiveKernel implements IKernelPlugin {
  readonly commTarget = COMM_TARGET;
  private _enabled = false;
  private _view = false;
  private _commId: string | undefined;
  private _graph = new DependencyGraph();
  /** each cell's imports, to tell whether a re-run changed them */
  private _imports = new Map<string, string>();
  /** modules compiled so far (by file): compiling one again changes what importing cells mean,
   *  also when another cell does it (a %%js cell recompiles its module) */
  private _modules = new Set<string>();

  constructor(private _host: IKernelHost) {}

  /** the graph is kept while reactive mode or the view is on */
  private get _tracking(): boolean {
    return this._enabled || this._view;
  }

  get wantsDeps(): boolean {
    return this._tracking;
  }

  async magic(line: string): Promise<{ text?: string; error?: string } | undefined> {
    const m = line.match(/^%(reactive|deps)(?:\s+(\S+))?$/);
    if (!m) return undefined;
    const [, which, arg = 'status'] = m;
    const on = which === 'reactive' ? this._enabled : this._view;
    if (arg === 'status') {
      const frontend = this._commId ? '' : ' (the reactive frontend plugin is not connected)';
      return { text: `${which === 'reactive' ? 'reactive mode' : 'dependency view'} is ${on ? 'on' : 'off'}${frontend}\n` };
    }
    if (arg !== 'on' && arg !== 'off') return { error: `usage: %${which} on|off|status` };
    if (!this._commId) {
      return { error: `%${which} needs the reactive frontend plugin, which is disabled or not loaded` };
    }
    if (which === 'deps') {
      this._setView(arg === 'on');
      this._send({ type: 'view', on: this._view });
      return {
        text: this._view
          ? 'dependency view on: cells show what they use and what uses them (run each cell once);\n' +
            'the graph is in the side panel. Dashed edges: effects through a shared handle (a Ref, ...)\n'
          : 'dependency view off\n'
      };
    }
    this._setEnabled(arg === 'on');
    this._send({ type: 'mode', enabled: this._enabled });
    return {
      text: this._enabled
        ? 'reactive mode on: run each cell once (e.g. Run All) so its dependencies are known; then\n' +
          'changing a cell re-runs the pure cells that depend on it and marks Effect cells stale\n'
        : 'reactive mode off\n'
    };
  }

  commOpen(commId: string, data: unknown): void {
    this._commId = commId;
    // a notebook saved in reactive mode / with the view switches them on when it connects
    const saved = (data ?? {}) as { enabled?: boolean; view?: boolean };
    if (saved.enabled) this._setEnabled(true);
    if (saved.view) this._setView(true);
  }

  commMsg(commId: string, data: unknown): void {
    if (commId !== this._commId) return;
    const msg = data as FrontendMessage;
    if (msg?.type === 'view') {
      this._setView(msg.on);
      this._send({ type: 'view', on: this._view });
    }
  }

  commClose(commId: string): void {
    if (this._commId === commId) this._commId = undefined;
  }

  async beforeInput(ctx: IInputContext): Promise<string | undefined> {
    if (!this._tracking || !ctx.cellId) return undefined;
    await this._forgetDeleted(ctx);
    if (!this._enabled || ctx.kind === 'module') return undefined;
    const analysis: IReplResult = await this._host.call({ type: 'analyze', text: ctx.text, file: ctx.file });
    if (!analysis.ok || !analysis.deps) return undefined;  // the compile reports parse errors
    const conflicts = this._graph.conflicts(ctx.cellId, analysis.deps.defines);
    if (conflicts.length) {
      const names = [...new Set(conflicts.map(c => c.name))].join(', ');
      return `${names} ${conflicts.length > 1 ? 'are' : 'is'} already defined in another cell. ` +
        'In a reactive notebook every name is defined by one cell; remove the other definition first.';
    }
    const cycle = this._graph.cycle(ctx.cellId, { ...analysis.deps, effectful: false });
    if (cycle.length) {
      return `This cell would form a cycle with ${cycle.length} other cell(s): it uses names defined by ` +
        'cells that depend on it. In a reactive notebook cells must not depend on each other in a cycle.';
    }
    return undefined;
  }

  async afterInput(ctx: IInputContext, result: IReplResult): Promise<void> {
    if (!this._tracking || !ctx.cellId || !result.ok) return;
    const id = ctx.cellId;
    const deps: ICellDeps = ctx.kind === 'module' ? NO_DEPS : { ...NO_DEPS, ...(result.deps ?? {}) };
    const known = this._graph.has(id);
    const before = this._graph.set(id, deps);
    const imports = [...deps.imports].sort().join(',');
    const importsChanged = known && (this._imports.get(id) ?? '') !== imports;
    this._imports.set(id, imports);
    this._sendGraph();
    if (!this._enabled) return;
    // a re-run the frontend makes for a propagation: the plan already covers its dependents
    if (ctx.metadata[PROPAGATE]) return;
    // a module compiled again changes what importing cells mean, like changed imports or instances
    const moduleAgain = ctx.kind === 'module' && (known || this._modules.has(ctx.file));
    if (ctx.kind === 'module') this._modules.add(ctx.file);
    const global = moduleAgain || importsChanged || deps.instances;
    const affected = this._graph.affected(id, [...new Set([...before, ...deps.defines])], global);
    const effectful = (cell: string) => this._graph.deps(cell)?.effectful ?? false;
    // an effect may have changed state behind a handle (a Ref, ...): the effect cells after it
    // that touch the same handle show old results now
    const afterEffect = deps.effectful ? this._effectDependents(id) : [];
    const stale = [...new Set([...affected.filter(effectful), ...afterEffect])];
    if (!affected.length && !stale.length) return;
    this._send({ type: 'propagate', run: affected.filter(cell => !effectful(cell)), stale });
  }

  /**
   * Cells deleted since the last execution leave the graph; in reactive mode their definitions
   * are dropped and their dependents marked stale.
   */
  private async _forgetDeleted(ctx: IInputContext): Promise<void> {
    const deleted = ctx.metadata.deletedCells;
    if (!Array.isArray(deleted)) return;
    const stale = new Set<string>();
    let changed = false;
    for (const id of deleted) {
      if (typeof id !== 'string' || !this._graph.has(id)) continue;
      const users = this._graph.affected(id, this._graph.deps(id)?.defines ?? []);
      const names = this._graph.remove(id);
      this._imports.delete(id);
      changed = true;
      if (!this._enabled) continue;
      if (names.length) await this._host.call({ type: 'forget', names });
      for (const cell of users) stale.add(cell);
    }
    if (changed) this._sendGraph();
    if (stale.size) this._send({ type: 'propagate', run: [], stale: [...stale] });
  }

  /** Effect cells after this one through shared handles (the view's effect edges), transitively. */
  private _effectDependents(id: string): string[] {
    const edges = viewEdges(this._graph.cells()).filter(e => e.kind === 'effect');
    const found = new Set<string>();
    const queue = [id];
    while (queue.length) {
      const at = queue.shift()!;
      for (const e of edges) {
        if (e.from === at && e.to !== id && !found.has(e.to)) {
          found.add(e.to);
          queue.push(e.to);
        }
      }
    }
    return [...found];
  }

  private _setEnabled(enabled: boolean): void {
    if (enabled === this._enabled) return;
    this._enabled = enabled;
    this._resetIfIdle();
  }

  private _setView(on: boolean): void {
    if (on === this._view) return;
    this._view = on;
    this._resetIfIdle();
    if (on) this._sendGraph();
  }

  /** forget the graph when nothing needs it any more */
  private _resetIfIdle(): void {
    if (this._tracking) return;
    this._graph = new DependencyGraph();
    this._imports.clear();
    this._modules.clear();
  }

  private _sendGraph(): void {
    if (this._view) this._send({ type: 'graph', cells: this._graph.cells() });
  }

  private _send(msg: ReactiveMessage): void {
    if (this._commId) this._host.sendComm(this._commId, msg);
  }
}
