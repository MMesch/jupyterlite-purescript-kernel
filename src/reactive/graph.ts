// The dependency graph of a reactive notebook (no JupyterLab or kernel code, unit-tested).
//
// Semantics:
//   - cell A feeds cell B if B uses a name A defines (names come from the compiler, Deps.hs)
//   - a name may be defined by one cell only; a cycle between cells is an error
//   - imports and instances change what other cells mean without a name to depend on: when a
//     cell's imports change, or it defines instances, it affects every cell that is not upstream
//     of it (conservative; the caller decides, see `global` in affected())
//   - after a change, the affected cells run in dependency order (ties: execution order)

/** What the REPL core reports for a cell (Deps.hs), plus whether its value is an action. */
export interface ICellDeps {
  defines: string[];
  uses: string[];
  /** modules the cell imports */
  imports: string[];
  instances: boolean;
  effectful: boolean;
  /** names it defines whose values are handles (Ref, Python, ...): see view.ts */
  handles?: string[];
}

interface INode extends ICellDeps {
  id: string;
  seq: number;
}

export interface IConflict {
  name: string;
  /** the cell that already defines the name */
  cell: string;
}

export class DependencyGraph {
  private _nodes = new Map<string, INode>();
  private _seq = 0;

  get size(): number {
    return this._nodes.size;
  }

  /** All cells (for the dependency view), in the order they first ran. */
  cells(): (ICellDeps & { id: string })[] {
    return [...this._nodes.values()].sort((a, b) => a.seq - b.seq).map(({ seq: _, ...cell }) => cell);
  }

  has(id: string): boolean {
    return this._nodes.has(id);
  }

  deps(id: string): ICellDeps | undefined {
    return this._nodes.get(id);
  }

  /** Names this cell would define that other cells already define. */
  conflicts(id: string, defines: string[]): IConflict[] {
    const result: IConflict[] = [];
    for (const name of defines) {
      for (const node of this._nodes.values()) {
        if (node.id !== id && node.defines.includes(name)) result.push({ name, cell: node.id });
      }
    }
    return result;
  }

  /** Cells (other than id) on a cycle through id if it had these dependencies; [] if none. */
  cycle(id: string, deps: ICellDeps): string[] {
    const nodes = new Map(this._nodes);
    nodes.set(id, { ...deps, id, seq: nodes.get(id)?.seq ?? this._seq });
    // id is on a cycle if it can reach itself; report the path's other cells
    const path: string[] = [];
    const seen = new Set<string>();
    const visit = (from: string): boolean => {
      for (const to of this._feeds(nodes, from)) {
        if (to === id) return true;
        if (seen.has(to)) continue;
        seen.add(to);
        path.push(to);
        if (visit(to)) return true;
        path.pop();
      }
      return false;
    };
    return visit(id) ? path : [];
  }

  /** Add or replace a cell. Returns the names it defined before (to find what changed). */
  set(id: string, deps: ICellDeps): string[] {
    const before = this._nodes.get(id);
    this._nodes.set(id, { ...deps, id, seq: before?.seq ?? this._seq++ });
    return before?.defines ?? [];
  }

  /** Remove a cell (deleted from the notebook); returns the names it defined. */
  remove(id: string): string[] {
    const before = this._nodes.get(id);
    this._nodes.delete(id);
    return before?.defines ?? [];
  }

  /**
   * The cells affected by a change of cell `id`: users of the changed names (before and after
   * the change) and, if `global` (its imports changed, or it has instances), every cell that is
   * not upstream of it. In the order they have to run; `id` itself is not included.
   */
  affected(id: string, changedNames: string[], global = false): string[] {
    const node = this._nodes.get(id);
    const affected = new Set<string>();
    const queue: string[] = [];
    const add = (to: string) => {
      if (to !== id && !affected.has(to)) {
        affected.add(to);
        queue.push(to);
      }
    };
    const names = new Set(changedNames);
    for (const other of this._nodes.values()) {
      if (other.uses.some(n => names.has(n))) add(other.id);
    }
    if (node && global) {
      const upstream = this._upstream(id);
      for (const other of this._nodes.values()) if (!upstream.has(other.id)) add(other.id);
    }
    while (queue.length) {
      for (const to of this._feeds(this._nodes, queue.shift()!)) add(to);
    }
    return this._order([...affected]);
  }

  /** Cells fed by `from`: by name, and all non-upstream cells if it has imports/instances. */
  private _feeds(nodes: Map<string, INode>, from: string): string[] {
    const node = nodes.get(from);
    if (!node) return [];
    const result = [...nodes.values()]
      .filter(other => other.id !== from && other.uses.some(n => node.defines.includes(n)))
      .map(other => other.id);
    return result;
  }

  private _upstream(id: string): Set<string> {
    const result = new Set<string>();
    const queue = [id];
    while (queue.length) {
      const to = queue.shift()!;
      for (const node of this._nodes.values()) {
        if (!result.has(node.id) && node.id !== id && this._feeds(this._nodes, node.id).includes(to)) {
          result.add(node.id);
          queue.push(node.id);
        }
      }
    }
    return result;
  }

  /** Topological order of the given cells (by name edges among them), ties by execution order. */
  private _order(ids: string[]): string[] {
    const set = new Set(ids);
    const indegree = new Map(ids.map(id => [id, 0]));
    for (const id of ids) {
      for (const to of this._feeds(this._nodes, id)) if (set.has(to)) indegree.set(to, indegree.get(to)! + 1);
    }
    const seq = (id: string) => this._nodes.get(id)?.seq ?? 0;
    const ready = ids.filter(id => indegree.get(id) === 0);
    const result: string[] = [];
    while (ready.length) {
      ready.sort((a, b) => seq(a) - seq(b));
      const id = ready.shift()!;
      result.push(id);
      for (const to of this._feeds(this._nodes, id)) {
        if (!set.has(to)) continue;
        indegree.set(to, indegree.get(to)! - 1);
        if (indegree.get(to) === 0) ready.push(to);
      }
    }
    // cells left over are on a cycle (refused when set, but be safe): run them last, in order
    return [...result, ...ids.filter(id => !result.includes(id)).sort((a, b) => seq(a) - seq(b))];
  }
}
