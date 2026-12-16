// Kernel side of reactive notebooks (a kernel plugin, see src/plugins.ts). Off until
// `%reactive on` or a notebook saved in reactive mode connects; while off, every hook returns
// right away and the REPL core is not asked for dependency analysis.
//
// The frontend (frontend.ts) opens a comm COMM_TARGET; over it the kernel asks for cells to be
// re-run (pure ones, in dependency order) or marked stale (Effect/Aff ones, deleted inputs).
import type { IInputContext, IKernelHost, IKernelPlugin, IReplResult } from '../plugins';
import { DependencyGraph, type ICellDeps } from './graph';

export const COMM_TARGET = 'purescript.reactive';
/** execute-request metadata on re-runs the frontend makes for a propagation */
export const PROPAGATE = 'purescriptReactive';

/** Messages from the kernel to the frontend. */
export type ReactiveMessage =
  | { type: 'mode'; enabled: boolean }
  | { type: 'propagate'; run: string[]; stale: string[] };

const NO_DEPS: ICellDeps = { defines: [], uses: [], imports: [], instances: false, effectful: false };

export function reactiveKernelPlugin(host: IKernelHost): IKernelPlugin {
  return new ReactiveKernel(host);
}

class ReactiveKernel implements IKernelPlugin {
  readonly commTarget = COMM_TARGET;
  private _enabled = false;
  private _commId: string | undefined;
  private _graph = new DependencyGraph();
  /** each cell's imports, to tell whether a re-run changed them */
  private _imports = new Map<string, string>();

  constructor(private _host: IKernelHost) {}

  get wantsDeps(): boolean {
    return this._enabled;
  }

  async magic(line: string): Promise<{ text?: string; error?: string } | undefined> {
    const m = line.match(/^%reactive(?:\s+(\S+))?$/);
    if (!m) return undefined;
    const arg = m[1] ?? 'status';
    if (arg === 'status') {
      const frontend = this._commId ? '' : ' (the reactive frontend plugin is not connected)';
      return { text: `reactive mode is ${this._enabled ? 'on' : 'off'}${frontend}\n` };
    }
    if (arg !== 'on' && arg !== 'off') return { error: 'usage: %reactive on|off|status' };
    if (!this._commId) {
      return { error: 'reactive mode needs the reactive frontend plugin, which is disabled or not loaded' };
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
    // a notebook saved in reactive mode switches it on when it connects
    if ((data as { enabled?: boolean } | undefined)?.enabled) this._setEnabled(true);
  }

  commClose(commId: string): void {
    if (this._commId === commId) this._commId = undefined;
  }

  async beforeInput(ctx: IInputContext): Promise<string | undefined> {
    if (!this._enabled || !ctx.cellId) return undefined;
    await this._forgetDeleted(ctx);
    if (ctx.kind === 'module') return undefined;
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
    if (!this._enabled || !ctx.cellId || !result.ok) return;
    const id = ctx.cellId;
    const deps: ICellDeps = ctx.kind === 'module' ? NO_DEPS : { ...NO_DEPS, ...(result.deps ?? {}) };
    const known = this._graph.has(id);
    const before = this._graph.set(id, deps);
    const imports = [...deps.imports].sort().join(',');
    const importsChanged = known && (this._imports.get(id) ?? '') !== imports;
    this._imports.set(id, imports);
    // a re-run the frontend makes for a propagation: the plan already covers its dependents
    if (ctx.metadata[PROPAGATE]) return;
    // a module cell changes what importing cells mean, like changed imports or instances
    const global = (known && ctx.kind === 'module') || importsChanged || deps.instances;
    const affected = this._graph.affected(id, [...new Set([...before, ...deps.defines])], global);
    if (!affected.length) return;
    const effectful = (cell: string) => this._graph.deps(cell)?.effectful ?? false;
    this._send({
      type: 'propagate',
      run: affected.filter(cell => !effectful(cell)),
      stale: affected.filter(effectful)
    });
  }

  /** Cells deleted since the last execution: drop their definitions, mark dependents stale. */
  private async _forgetDeleted(ctx: IInputContext): Promise<void> {
    const deleted = ctx.metadata.deletedCells;
    if (!Array.isArray(deleted)) return;
    const stale = new Set<string>();
    for (const id of deleted) {
      if (typeof id !== 'string' || !this._graph.has(id)) continue;
      const names = this._graph.remove(id);
      this._imports.delete(id);
      if (names.length) await this._host.call({ type: 'forget', names });
      for (const cell of this._graph.affected(id, names)) stale.add(cell);
    }
    if (stale.size) this._send({ type: 'propagate', run: [], stale: [...stale] });
  }

  private _setEnabled(enabled: boolean): void {
    if (enabled === this._enabled) return;
    this._enabled = enabled;
    if (!enabled) {
      this._graph = new DependencyGraph();
      this._imports.clear();
    }
  }

  private _send(msg: ReactiveMessage): void {
    if (this._commId) this._host.sendComm(this._commId, msg);
  }
}
