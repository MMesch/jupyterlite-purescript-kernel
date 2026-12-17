// The dependency view (%deps on): each cell shows what it uses and what uses it, the cells
// upstream and downstream of the active cell are highlighted, and a side panel draws the graph.
// The kernel plugin (kernel.ts) sends the cells' dependencies; edges and layout: view.ts.
import type { JupyterFrontEnd } from '@jupyterlab/application';
import type { Cell } from '@jupyterlab/cells';
import type { INotebookTracker, NotebookPanel } from '@jupyterlab/notebook';
import { Widget } from '@lumino/widgets';

import { layout, related, viewEdges, type IViewCell, type IViewEdge } from './view';

const FOOTER = 'lite-fp-purescript-deps';
const UP = 'lite-fp-purescript-dep-up';
const DOWN = 'lite-fp-purescript-dep-down';
const VIEW = 'lite-fp-purescript-deps-on';
const METADATA = 'purescript';
const SVG = 'http://www.w3.org/2000/svg';

interface IState {
  on: boolean;
  /** dependencies by cell id, as the kernel sent them */
  cells: Map<string, IViewCell>;
}

export function isViewSaved(panel: NotebookPanel): boolean {
  const meta = panel.model?.getMetadata(METADATA) as { deps?: boolean } | undefined;
  return !!meta?.deps;
}

/** The view of all notebooks; `request` asks a notebook's kernel to switch it on or off. */
export class DependencyView {
  private _states = new WeakMap<NotebookPanel, IState>();
  private _panel = new DependencyPanel(this);

  constructor(
    private _app: JupyterFrontEnd,
    private _tracker: INotebookTracker,
    private _request: (panel: NotebookPanel, on: boolean) => void
  ) {
    _tracker.currentChanged.connect(() => this._panel.update());
    _tracker.activeCellChanged.connect(() => {
      const panel = _tracker.currentWidget;
      if (panel) this._highlight(panel);
    });
  }

  isOn(panel: NotebookPanel | null): boolean {
    return !!panel && !!this._states.get(panel)?.on;
  }

  /** The command: switch the current notebook's view. */
  toggle(): void {
    const panel = this._tracker.currentWidget;
    if (panel) this._request(panel, !this.isOn(panel));
  }

  /** The kernel switched the view (%deps, the command, a saved notebook). */
  setView(panel: NotebookPanel, on: boolean): void {
    const state = this._state(panel);
    state.on = on;
    if (!on) state.cells.clear();
    const meta = (panel.model?.getMetadata(METADATA) ?? {}) as Record<string, unknown>;
    if (!!meta.deps !== on) panel.model?.setMetadata(METADATA, { ...meta, deps: on });
    panel.toggleClass(VIEW, on);
    this._render(panel);
    if (on) {
      if (!this._panel.isAttached) this._app.shell.add(this._panel, 'right', { rank: 900 });
      this._app.shell.activateById(this._panel.id);
    }
    this._panel.update();
  }

  setGraph(panel: NotebookPanel, cells: IViewCell[]): void {
    const state = this._state(panel);
    state.cells = new Map(cells.map(cell => [cell.id, cell]));
    this._render(panel);
    this._panel.update();
  }

  /** Draw again (a cell finished running: its execution count, the labels, changed). */
  refresh(panel: NotebookPanel): void {
    if (!this.isOn(panel)) return;
    this._render(panel);
  }

  /** A kernel restart forgets everything. */
  reset(panel: NotebookPanel): void {
    this._state(panel).cells.clear();
    this._render(panel);
    this._panel.update();
  }

  /** The graph of a notebook: its cells in notebook order, their edges. */
  graph(panel: NotebookPanel): { cells: IViewCell[]; edges: IViewEdge[] } {
    const state = this._state(panel);
    const cells = panel.content.widgets
      .map(cell => state.cells.get(cell.model.id))
      .filter((cell): cell is IViewCell => !!cell);
    return { cells, edges: viewEdges(cells) };
  }

  get current(): NotebookPanel | null {
    return this._tracker.currentWidget;
  }

  /** Select a cell and scroll to it. */
  select(panel: NotebookPanel, id: string): void {
    const index = panel.content.widgets.findIndex(cell => cell.model.id === id);
    if (index < 0) return;
    panel.content.activeCellIndex = index;
    void panel.content.scrollToItem(index);
    this._app.shell.activateById(panel.id);
  }

  /** "[n]": a cell as its execution count (as in errors: "cell [3]"). */
  label(panel: NotebookPanel, id: string): string {
    const cell = panel.content.widgets.find(c => c.model.id === id);
    const count = (cell?.model as { executionCount?: number | null } | undefined)?.executionCount;
    return `[${count ?? ' '}]`;
  }

  private _state(panel: NotebookPanel): IState {
    let state = this._states.get(panel);
    if (!state) {
      state = { on: false, cells: new Map() };
      this._states.set(panel, state);
    }
    return state;
  }

  /** The line under each cell: "x ← [3] · → [8] [9] · ⚡ counter after [4]". */
  private _render(panel: NotebookPanel): void {
    const state = this._state(panel);
    const { edges } = this.graph(panel);
    for (const cell of panel.content.widgets) {
      cell.node.querySelector(`:scope > .${FOOTER}`)?.remove();
      const deps = state.cells.get(cell.model.id);
      if (!state.on || !deps) continue;
      const footer = this._footer(panel, cell.model.id, deps, edges);
      if (!footer) continue;
      const outputs = cell.node.querySelector(':scope > .jp-Cell-outputWrapper');
      cell.node.insertBefore(footer, outputs);
    }
    this._highlight(panel);
  }

  private _footer(panel: NotebookPanel, id: string, deps: IViewCell, edges: IViewEdge[]): HTMLElement | undefined {
    const parts: (string | Node)[][] = [];
    const ref = (target: string) => {
      const span = document.createElement('span');
      span.className = `${FOOTER}-ref`;
      span.textContent = this.label(panel, target);
      span.title = 'go to the cell';
      span.onclick = event => {
        event.stopPropagation();
        this.select(panel, target);
      };
      return span;
    };
    const into = edges.filter(e => e.to === id && e.kind === 'name');
    if (into.length) {
      parts.push(['uses ', ...into.flatMap((e, i) => [i ? ', ' : '', `${e.names.join(', ')} ← `, ref(e.from)])]);
    }
    const out = edges.filter(e => e.from === id && e.kind === 'name');
    if (out.length) parts.push(['used by ', ...out.flatMap((e, i) => [i ? ' ' : '', ref(e.to)])]);
    const after = edges.filter(e => e.to === id && e.kind === 'effect');
    const before = edges.filter(e => e.from === id && e.kind === 'effect');
    if (after.length || before.length) {
      parts.push([
        '⚡ ',
        ...after.flatMap((e, i) => [i ? ', ' : '', `${e.names.join(', ')} after `, ref(e.from)]),
        after.length && before.length ? ', ' : '',
        ...before.flatMap((e, i) => [i ? ', ' : '', `${e.names.join(', ')} before `, ref(e.to)])
      ]);
    } else if (deps.effectful) {
      parts.push(['⚡ effect']);
    }
    if (!parts.length) return undefined;
    const footer = document.createElement('div');
    footer.className = FOOTER;
    parts.forEach((part, i) => {
      if (i) footer.append('  ·  ');
      footer.append(...part);
    });
    return footer;
  }

  /** Cells upstream / downstream of the active cell. */
  private _highlight(panel: NotebookPanel): void {
    const active = panel.content.activeCell;
    const state = this._state(panel);
    let up = new Set<string>();
    let down = new Set<string>();
    if (state.on && active && state.cells.has(active.model.id)) {
      ({ up, down } = related(active.model.id, this.graph(panel).edges));
    }
    for (const cell of panel.content.widgets as readonly Cell[]) {
      cell.toggleClass(UP, up.has(cell.model.id));
      cell.toggleClass(DOWN, down.has(cell.model.id));
    }
    this._panel.update();
  }
}

/** The side panel: the current notebook's graph, top-down. */
class DependencyPanel extends Widget {
  constructor(private _view: DependencyView) {
    super();
    this.id = 'lite-fp-purescript-deps-panel';
    this.addClass('lite-fp-purescript-deps-panel');
    this.title.label = 'Cell dependencies';
    this.title.caption = 'PureScript cell dependencies (%deps on)';
    this.title.closable = true;
  }

  protected onUpdateRequest(): void {
    this.node.textContent = '';
    const panel = this._view.current;
    if (!panel || !this._view.isOn(panel)) {
      const note = document.createElement('p');
      note.textContent = 'Run %deps on in a PureScript notebook to see how its cells depend on each other.';
      this.node.appendChild(note);
      return;
    }
    const { cells, edges } = this._view.graph(panel);
    if (!cells.length) {
      const note = document.createElement('p');
      note.textContent = 'Run the cells (e.g. Run All) to see their dependencies.';
      this.node.appendChild(note);
      return;
    }
    this.node.appendChild(this._svg(panel, cells, edges));
  }

  protected onAfterShow(): void {
    this.update();
  }

  private _svg(panel: NotebookPanel, cells: IViewCell[], edges: IViewEdge[]): SVGSVGElement {
    const W = 132, H = 34, GAP_X = 20, GAP_Y = 46, PAD = 16;
    const nodes = layout(cells, edges);
    const pos = new Map(nodes.map(n => [n.id, { x: PAD + n.column * (W + GAP_X), y: PAD + n.layer * (H + GAP_Y) }]));
    // room on the right for edges that go around rows
    const width = PAD * 2 + (Math.max(...nodes.map(n => n.column)) + 1) * (W + GAP_X) - GAP_X + 100;
    const height = PAD * 2 + (Math.max(...nodes.map(n => n.layer)) + 1) * (H + GAP_Y) - GAP_Y;
    const el = <K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>) => {
      const e = document.createElementNS(SVG, tag);
      for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
      return e;
    };
    const svg = el('svg', { width, height, viewBox: `0 0 ${width} ${height}`, class: 'lite-fp-purescript-deps-graph' });
    const defs = el('defs', {});
    for (const kind of ['name', 'effect']) {
      const marker = el('marker', { id: `lite-fp-arrow-${kind}`, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' });
      marker.appendChild(el('path', { d: 'M 0 0 L 10 5 L 0 10 z', class: `lite-fp-deps-arrow-${kind}` }));
      defs.appendChild(marker);
    }
    svg.appendChild(defs);

    const active = panel.content.activeCell?.model.id;
    const { up, down } = active ? related(active, edges) : { up: new Set<string>(), down: new Set<string>() };
    for (const edge of edges) {
      const a = pos.get(edge.from), b = pos.get(edge.to);
      if (!a || !b) continue;
      let d: string, lx: number, ly: number;
      if (b.y > a.y && b.y - a.y <= H + GAP_Y) {
        // to the next row: straight down
        const [x1, y1, x2, y2] = [a.x + W / 2, a.y + H, b.x + W / 2, b.y];
        d = `M ${x1} ${y1} C ${x1} ${y1 + GAP_Y / 2}, ${x2} ${y2 - GAP_Y / 2}, ${x2} ${y2}`;
        [lx, ly] = [(x1 + x2) / 2, (y1 + y2) / 2];
      } else {
        // skipping rows, or to a cell above or beside (out of notebook order): around the right side
        const [x1, y1, x2, y2] = [a.x + W, a.y + H / 2, b.x + W, b.y + H / 2];
        const bulge = Math.max(x1, x2) + GAP_X + 10 * Math.min(4, Math.abs(y2 - y1) / (H + GAP_Y));
        d = `M ${x1} ${y1} C ${bulge} ${y1}, ${bulge} ${y2}, ${x2} ${y2}`;
        [lx, ly] = [bulge, (y1 + y2) / 2];
      }
      const lit = (edge.from === active || up.has(edge.from)) && (edge.to === active || down.has(edge.to) || up.has(edge.to));
      svg.appendChild(el('path', {
        d,
        class: `lite-fp-deps-edge lite-fp-deps-edge-${edge.kind}${lit ? ' lite-fp-deps-lit' : ''}`,
        'marker-end': `url(#lite-fp-arrow-${edge.kind})`
      }));
      const label = el('text', { x: lx + 4, y: ly + 3, class: `lite-fp-deps-label lite-fp-deps-label-${edge.kind}` });
      const text = (edge.kind === 'effect' ? '⚡ ' : '') + edge.names.join(', ');
      label.textContent = text.length > 22 ? text.slice(0, 21) + '…' : text;
      svg.appendChild(label);
    }
    for (const cell of cells) {
      const p = pos.get(cell.id)!;
      const role = cell.id === active ? ' lite-fp-deps-active' : up.has(cell.id) ? ' lite-fp-deps-up' : down.has(cell.id) ? ' lite-fp-deps-down' : '';
      const g = el('g', { class: `lite-fp-deps-node${role}`, transform: `translate(${p.x} ${p.y})` });
      g.appendChild(el('rect', { width: W, height: H, rx: 5 }));
      const title = el('text', { x: 8, y: 14, class: 'lite-fp-deps-node-title' });
      title.textContent = `${this._view.label(panel, cell.id)}${cell.effectful ? ' ⚡' : ''}`;
      const names = el('text', { x: 8, y: 28, class: 'lite-fp-deps-node-names' });
      const shown = cell.defines.join(', ') ||
        (cell.imports.length ? `import ${cell.imports.join(', ')}` : cell.effectful ? 'effect' : 'expression');
      names.textContent = shown.length > 19 ? shown.slice(0, 18) + '…' : shown;
      const tooltip = el('title', {});
      tooltip.textContent = `defines: ${cell.defines.join(', ') || '-'}\nuses: ${cell.uses.join(', ') || '-'}` +
        (cell.handles?.length ? `\nhandles: ${cell.handles.join(', ')}` : '');
      g.append(tooltip, title, names);
      g.addEventListener('click', () => this._view.select(panel, cell.id));
      svg.appendChild(g);
    }
    return svg;
  }
}
