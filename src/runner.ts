// The output of a running cell: the kernel publishes a display_data with RUN_MIME and the run's id;
// the renderer for that MIME type gives the run an element in the cell's output, which the cell
// draws into (Kernel.Output.element; the code runs in the session's runtime, runtime.ts). The JS
// stays in memory, out of the saved notebook.
import type { IRenderMime } from '@jupyterlab/rendermime-interfaces';
import { Widget } from '@lumino/widgets';

import { cleanUp, type Modules } from './runtime';

export const RUN_MIME = 'application/vnd.lite-fp.purescript-run+json';

/** Runs waiting for their output element, by id. Outputs of earlier sessions have no entry. */
export const runs = new Map<string, (output: HTMLElement) => void>();

/** What the saved output holds. */
export interface IRunData {
  runId: string;
}

// --- Source maps: runtime stack traces back to PureScript positions --------------------------

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Decoded "mappings": per generated line, segments [column, source, line, sourceColumn]. */
function decodeMappings(mappings: string): number[][][] {
  const lines: number[][][] = [];
  let source = 0, line = 0, column = 0;
  for (const text of mappings.split(';')) {
    const segments: number[][] = [];
    let generated = 0;
    for (const seg of text.split(',')) {
      if (!seg) continue;
      const values: number[] = [];
      let value = 0, shift = 0;
      for (const ch of seg) {
        const digit = B64.indexOf(ch);
        value += (digit & 31) << shift;
        if (digit & 32) {
          shift += 5;
        } else {
          values.push(value & 1 ? -(value >> 1) : value >> 1);
          value = 0;
          shift = 0;
        }
      }
      generated += values[0];
      if (values.length >= 4) {
        source += values[1];
        line += values[2];
        column += values[3];
        segments.push([generated, source, line, column]);
      }
    }
    lines.push(segments);
  }
  return lines;
}

/** Append the PureScript position to frames like purescript/Mod.js:12:5 (1-based). */
export function mapStack(text: string, modules: Modules): string {
  const decoded = new Map<string, { sources: string[]; lines: number[][][]; js: string[] } | null>();
  return text.replace(/purescript\/([^\s:()]+)\.js:(\d+):(\d+)/g, (frame, mod: string, l: string, c: string) => {
    if (!decoded.has(mod)) {
      const json = modules[mod]?.['index.js.map'];
      try {
        const map = json ? JSON.parse(json) : undefined;
        const js = (modules[mod]?.['index.js'] ?? '').split('\n');
        decoded.set(mod, map ? { sources: map.sources, lines: decodeMappings(map.mappings), js } : null);
      } catch {
        decoded.set(mod, null);
      }
    }
    const map = decoded.get(mod);
    const segments = map?.lines[+l - 1];
    if (!map || !segments?.length) return frame;
    // the REPL's generated bindings have no PureScript position; purs maps them to an
    // unrelated line, so leave those frames alone
    if (/^var (it|\$dollarmain) = /.test(map.js[+l - 1] ?? '')) return frame;
    // the last segment starting at or before the column, else the line's first one (purs often
    // maps a call only at its arguments; the line is still the same statement)
    const best = segments.filter(seg => seg[0] <= +c - 1).at(-1) ?? segments[0];
    return `${frame} [${map.sources[best[1]]}:${best[2] + 1}:${best[3] + 1}]`;
  });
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
