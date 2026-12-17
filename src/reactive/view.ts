// What the dependency view draws (no JupyterLab code, unit-tested: test/view.test.mjs).
//
// - name edges: from the cell that defines a name to the cells that use it (the closest
//   definition above the user, else the last one);
// - effect edges: effectful cells that touch the same handle (a value of an opaque foreign type,
//   e.g. a Ref, the Python interpreter, an element: Deps "handles"), in notebook order. A cell
//   touches a handle it uses, and the handles used by the pure definitions it uses
//   (`tick = Ref.modify_ (_ + 1) counter`; a cell running `tick` touches `counter`). Effects
//   without a shared name (console, network) cannot be seen; those cells are only marked.
import type { ICellDeps } from './graph';

export interface IViewCell extends ICellDeps {
  id: string;
}

export interface IViewEdge {
  from: string;
  to: string;
  kind: 'name' | 'effect';
  /** the names (name edge) or handles (effect edge) the edge stands for */
  names: string[];
}

/** Edges between cells given in notebook order. */
export function viewEdges(cells: IViewCell[]): IViewEdge[] {
  const edges = new Map<string, IViewEdge>();
  const add = (from: number, to: number, kind: IViewEdge['kind'], name: string) => {
    const key = `${kind}:${from}:${to}`;
    const edge = edges.get(key) ?? { from: cells[from].id, to: cells[to].id, kind, names: [] };
    if (!edge.names.includes(name)) edge.names.push(name);
    edges.set(key, edge);
  };

  const definers = new Map<string, number[]>();
  cells.forEach((cell, i) => {
    for (const name of cell.defines) definers.set(name, [...(definers.get(name) ?? []), i]);
  });
  /** the cell whose definition of name cell i sees */
  const definer = (name: string, i: number): number | undefined => {
    const ds = (definers.get(name) ?? []).filter(d => d !== i);
    return ds.filter(d => d < i).at(-1) ?? ds.at(-1);
  };
  const usesFrom: [number, string][][] = cells.map((cell, i) =>
    cell.uses.flatMap(name => {
      const d = definer(name, i);
      return d === undefined ? [] : [[d, name] as [number, string]];
    })
  );
  usesFrom.forEach((from, i) => from.forEach(([d, name]) => add(d, i, 'name', name)));

  // the handles each cell touches
  const handles = new Set(cells.flatMap(cell => cell.handles ?? []));
  const memo = new Map<number, Set<string>>();
  const touches = (i: number, seen = new Set<number>()): Set<string> => {
    const known = memo.get(i);
    if (known) return known;
    const result = new Set<string>();
    if (seen.has(i)) return result;  // a cycle (possible outside reactive mode)
    seen.add(i);
    for (const name of cells[i].uses) {
      if (handles.has(name) && !cells[i].defines.includes(name)) result.add(name);
    }
    for (const [d] of usesFrom[i]) {
      // through pure definitions only: an effectful definer's effects ran once, its values are values
      if (!cells[d].effectful) for (const h of touches(d, seen)) result.add(h);
    }
    memo.set(i, result);
    return result;
  };
  for (const h of handles) {
    const users = cells.map((_, i) => i).filter(i => cells[i].effectful && touches(i).has(h));
    for (let k = 1; k < users.length; k++) add(users[k - 1], users[k], 'effect', h);
  }
  return [...edges.values()];
}

export interface ILayoutNode {
  id: string;
  /** row (0: no dependencies above it) and column within the row */
  layer: number;
  column: number;
}

/**
 * Rows for drawing the graph top-down in a narrow side panel: cells that are connected form a
 * group, groups are stacked (in notebook order). Within a group, a cell goes one row below the
 * lowest of the cells above it (in the notebook) that it depends on; within a row, notebook order.
 * Edges to cells further up in the notebook do not push it down (cycles or out-of-order cells
 * still get a place).
 */
export function layout(cells: { id: string }[], edges: IViewEdge[]): ILayoutNode[] {
  const position = new Map(cells.map((cell, i) => [cell.id, i]));
  // groups: connected components over all edges
  const group = new Map<string, number>();
  let groups = 0;
  for (const cell of cells) {
    if (group.has(cell.id)) continue;
    const queue = [cell.id];
    group.set(cell.id, groups);
    while (queue.length) {
      const at = queue.shift()!;
      for (const e of edges) {
        const other = e.from === at ? e.to : e.to === at ? e.from : undefined;
        if (other !== undefined && position.has(other) && !group.has(other)) {
          group.set(other, groups);
          queue.push(other);
        }
      }
    }
    groups++;
  }
  // rows within each group, then the groups one below the other
  const row = new Map<string, number>();
  cells.forEach((cell, i) => {
    let r = 0;
    for (const e of edges) {
      if (e.to === cell.id && (position.get(e.from) ?? Infinity) < i) r = Math.max(r, (row.get(e.from) ?? 0) + 1);
    }
    row.set(cell.id, r);
  });
  const offset: number[] = [];
  let next = 0;
  for (let g = 0; g < groups; g++) {
    offset[g] = next;
    next += Math.max(...cells.filter(c => group.get(c.id) === g).map(c => row.get(c.id)!)) + 1;
  }
  const columns = new Map<number, number>();
  return cells.map(cell => {
    const layer = offset[group.get(cell.id)!] + row.get(cell.id)!;
    const column = columns.get(layer) ?? 0;
    columns.set(layer, column + 1);
    return { id: cell.id, layer, column };
  });
}

/** The cells upstream and downstream of a cell, over all edges. */
export function related(id: string, edges: IViewEdge[]): { up: Set<string>; down: Set<string> } {
  const walk = (start: string, next: (e: IViewEdge) => [string, string]): Set<string> => {
    const seen = new Set<string>();
    const queue = [start];
    while (queue.length) {
      const at = queue.shift()!;
      for (const edge of edges) {
        const [from, to] = next(edge);
        if (from === at && to !== id && !seen.has(to)) {
          seen.add(to);
          queue.push(to);
        }
      }
    }
    return seen;
  };
  return { up: walk(id, e => [e.to, e.from]), down: walk(id, e => [e.from, e.to]) };
}
