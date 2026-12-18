// The output of a running cell: the kernel publishes a display_data with RUN_MIME and the run's id;
// the renderer for that MIME type gives the run an element in the cell's output, which the cell
// draws into (Kernel.Output.element; the code runs in the session's runtime, runtime.ts). The JS
// stays in memory, out of the saved notebook.
import type { IRenderMime } from '@jupyterlab/rendermime-interfaces';
import { Widget } from '@lumino/widgets';

import { cleanUp } from './runtime';

export const RUN_MIME = 'application/vnd.lite-fp.purescript-run+json';

/** Runs waiting for their output element, by id. Outputs of earlier sessions have no entry. */
export const runs = new Map<string, (output: HTMLElement) => void>();

/** What the saved output holds. */
export interface IRunData {
  runId: string;
}

/** Renderer for RUN_MIME: the element a run draws into. */
export class RunRenderer extends Widget implements IRenderMime.IRenderer {
  private _runId: string | undefined;
  private _output: HTMLElement | undefined;

  constructor() {
    super();
    this.addClass('lite-fp-purescript-run');
  }

  async renderModel(model: IRenderMime.IMimeModel): Promise<void> {
    const { runId } = model.data[RUN_MIME] as unknown as IRunData;
    if (runId === this._runId) return;  // already showing it
    this._runId = runId;
    this._cleanUp();
    this.node.textContent = '';
    const attach = runs.get(runId);
    if (!attach) {
      // an output from an earlier session: running it again would repeat its effects
      const note = document.createElement('div');
      note.className = 'lite-fp-purescript-stale';
      note.textContent = 'PureScript output from an earlier session; run the cell again to see it.';
      this.node.appendChild(note);
      return;
    }
    runs.delete(runId);
    const output = document.createElement('div');
    output.className = 'lite-fp-purescript-output';
    this.node.appendChild(output);
    this._output = output;
    attach(output);
  }

  /** The output goes away (cell re-run, outputs cleared, notebook closed): stop what it started. */
  dispose(): void {
    this._cleanUp();
    super.dispose();
  }

  private _cleanUp(): void {
    if (this._output) cleanUp(this._output);
    this._output = undefined;
  }
}

export const rendererFactory: IRenderMime.IRendererFactory = {
  safe: false,
  mimeTypes: [RUN_MIME],
  defaultRank: 50,
  createRenderer: () => new RunRenderer()
};
