// Frontend side of reactive notebooks: a JupyterLab plugin of its own (it can be disabled with
// the site's disabledExtensions). For every notebook with a PureScript kernel it opens the comm
// to the kernel plugin (kernel.ts), keeps the mode in the notebook's metadata, re-runs the cells
// the kernel asks for and marks stale ones.
import type { JupyterFrontEnd, JupyterFrontEndPlugin } from '@jupyterlab/application';
import { CodeCell, type Cell } from '@jupyterlab/cells';
import { INotebookTracker, NotebookActions, type NotebookPanel } from '@jupyterlab/notebook';

import { COMM_TARGET, PROPAGATE, type ReactiveMessage } from './kernel';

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

function connect(panel: NotebookPanel): void {
  const open = () => {
    const kernel = panel.sessionContext.session?.kernel;
    if (!kernel || kernel.name !== 'purescript') return;
    const comm = kernel.createComm(COMM_TARGET);
    comm.onMsg = msg => {
      const data = msg.content.data as unknown as ReactiveMessage;
      if (data.type === 'mode') setReactive(panel, data.enabled);
      else if (data.type === 'propagate') void propagate(panel, data);
    };
    const enabled = isReactive(panel);
    panel.toggleClass(REACTIVE, enabled);
    comm.open({ enabled });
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
  activate: (_app: JupyterFrontEnd, tracker: INotebookTracker) => {
    tracker.widgetAdded.connect((_, panel) => connect(panel));
    // a stale cell is up to date again once it runs
    NotebookActions.executed.connect((_, { cell }) => cell.removeClass(STALE));
  }
});
