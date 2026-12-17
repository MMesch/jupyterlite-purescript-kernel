// Frontend side of reactive notebooks: a JupyterLab plugin of its own (it can be disabled with
// the site's disabledExtensions). For every notebook with a PureScript kernel it opens the comm
// to the kernel plugin (kernel.ts), keeps the mode in the notebook's metadata, re-runs the cells
// the kernel asks for and marks stale ones; the dependency view (depsview.ts) uses the same comm.
import type { JupyterFrontEnd, JupyterFrontEndPlugin } from '@jupyterlab/application';
import { ICommandPalette } from '@jupyterlab/apputils';
import type { Kernel } from '@jupyterlab/services';
import { CodeCell, type Cell } from '@jupyterlab/cells';
import { INotebookTracker, NotebookActions, type NotebookPanel } from '@jupyterlab/notebook';

import { DependencyView, isViewSaved } from './depsview';
import { COMM_TARGET, PROPAGATE, type FrontendMessage, type ReactiveMessage } from './kernel';

const COMMAND = 'purescript:toggle-dependencies';
/** the open comm of each notebook */
const comms = new WeakMap<NotebookPanel, Kernel.IComm>();

const STALE = 'lite-fp-purescript-stale';
const REACTIVE = 'lite-fp-purescript-reactive';
const METADATA = 'purescript';

function isReactive(panel: NotebookPanel): boolean {
  const meta = panel.model?.getMetadata(METADATA) as { reactive?: boolean } | undefined;
  return !!meta?.reactive;
}

function setReactive(panel: NotebookPanel, enabled: boolean): void {
  const meta = (panel.model?.getMetadata(METADATA) ?? {}) as Record<string, unknown>;
  panel.model?.setMetadata(METADATA, { ...meta, reactive: enabled });
  panel.toggleClass(REACTIVE, enabled);
  if (!enabled) for (const cell of panel.content.widgets) cell.removeClass(STALE);
}

function cellById(panel: NotebookPanel, id: string): Cell | undefined {
  return panel.content.widgets.find(cell => cell.model.id === id);
}

/** Re-run cells one after the other (they come in dependency order) and mark stale ones. */
async function propagate(panel: NotebookPanel, msg: Extract<ReactiveMessage, { type: 'propagate' }>): Promise<void> {
  for (const id of msg.stale) cellById(panel, id)?.addClass(STALE);
  for (const id of msg.run) {
    const cell = cellById(panel, id);
    if (!(cell instanceof CodeCell)) continue;
    cell.removeClass(STALE);
    await CodeCell.execute(cell, panel.sessionContext, { [PROPAGATE]: true });
  }
}

function connect(panel: NotebookPanel, view: DependencyView): void {
  const open = () => {
    view.reset(panel);
    const kernel = panel.sessionContext.session?.kernel;
    if (!kernel || kernel.name !== 'purescript') return;
    const comm = kernel.createComm(COMM_TARGET);
    comm.onMsg = msg => {
      const data = msg.content.data as unknown as ReactiveMessage;
      if (data.type === 'mode') setReactive(panel, data.enabled);
      else if (data.type === 'propagate') void propagate(panel, data);
      else if (data.type === 'view') view.setView(panel, data.on);
      else if (data.type === 'graph') view.setGraph(panel, data.cells);
    };
    const enabled = isReactive(panel);
    panel.toggleClass(REACTIVE, enabled);
    comms.set(panel, comm);
    comm.open({ enabled, view: isViewSaved(panel) });
    if (isViewSaved(panel)) view.setView(panel, true);
  };
  panel.sessionContext.kernelChanged.connect(() => {
    void panel.sessionContext.ready.then(open);
  });
  void panel.sessionContext.ready.then(open);
}

export const reactiveFrontendPlugin = (id: string): JupyterFrontEndPlugin<void> => ({
  id,
  description: 'Reactive notebooks for the PureScript kernel (%reactive on)',
  autoStart: true,
  requires: [INotebookTracker],
  optional: [ICommandPalette],
  activate: (app: JupyterFrontEnd, tracker: INotebookTracker, palette: ICommandPalette | null) => {
    const view = new DependencyView(app, tracker, (panel, on) => {
      const msg: FrontendMessage = { type: 'view', on };
      comms.get(panel)?.send(msg as any);
    });
    app.commands.addCommand(COMMAND, {
      label: 'Show PureScript Cell Dependencies',
      caption: 'What each cell uses and what uses it, and a graph in the side panel (%deps on)',
      isEnabled: () => !!tracker.currentWidget && comms.has(tracker.currentWidget),
      isToggled: () => view.isOn(tracker.currentWidget),
      execute: () => view.toggle()
    });
    palette?.addItem({ command: COMMAND, category: 'PureScript' });
    tracker.widgetAdded.connect((_, panel) => connect(panel, view));
    // a stale cell is up to date again once it runs; its new execution count shows in the view
    NotebookActions.executed.connect((_, { notebook, cell }) => {
      cell.removeClass(STALE);
      const panel = tracker.find(p => p.content === notebook);
      if (panel) view.refresh(panel);
    });
  }
});
