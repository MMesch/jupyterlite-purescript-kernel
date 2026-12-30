// The PureScript kernel: a JupyterLite kernel around a Session (session.ts: the compiler in a
// worker, the runtime where compiled cells run). It turns execute, complete and inspect requests
// into session calls and the session's callbacks into Jupyter messages; expressions draw into
// their cell's output (runner.ts). Plugins (src/plugins.ts) add magics and hook into cells.
import type { KernelMessage } from '@jupyterlab/services';
import { BaseKernel, type IKernel } from '@jupyterlite/services';

import type { IInputContext, IKernelHost, IKernelPlugin, IReplResult, KernelPluginFactory } from './plugins';
import { RUN_MIME, runs } from './runner';
import { Session, VERSION, type ExecuteResult, type ICellInput, type IFileAccess } from './session';

export type { IFileAccess } from './session';

export interface IPureScriptKernelOptions extends IKernel.IOptions {
  /** URL of the directory with worker.js, purs-repl-core.wasm, bundle.json and output/ */
  assetsUrl: string;
  /** optional features (src/plugins.ts) */
  plugins?: KernelPluginFactory[];
  /** JupyterLite's file storage, for %load */
  files?: IFileAccess;
}

const HELP = `PureScript kernel (purs ${VERSION} compiled to WebAssembly)

Cells work like \`purs repl\`: imports and declarations are kept, an expression is evaluated
(Effect values are run, other values are shown with Show). purs repl's directives work too:
  :type EXPR   :kind TYPE   :browse MODULE   :show import   :show loaded   :clear

Values are computed once: a cell's definitions are evaluated when it runs and reused by later
cells (also state, e.g. a Ref). A redefinition is used from then on; code defined earlier keeps
what it was built with (like ghci). \`x <- action\` runs an Effect (or an Aff, until it
completes) and keeps its result as x. Code that shows something (DOM, p5, Halogen) draws into
the cell's output: \`import Kernel.Output (element, onCleanup)\`, then \`el <- element\` when the
cell starts; \`onCleanup stop\` runs stop when the output goes away (e.g. the cell runs again).

Module cells: a cell starting with \`module Name where\` is compiled as a module; import it
in other cells. Its JavaScript (for \`foreign import\`s) goes into a cell starting with
\`%%js Name\` (ES module syntax, \`export const ...\`).

Magics (first line of a cell):
  %install PKG ...      install packages (and dependencies) from the package set
  %install-js NAME URL  make \`import ... from "NAME"\` in %%js cells load URL (an ES module)
  %%js NAME             the rest of the cell is the foreign module of module NAME
  %load PATH ...        compile modules from files (Foo.purs, with Foo.js next to it as its
                        foreign module); a directory loads all .purs files in it
  %%python              the rest of the cell is Python (pyjs: CPython from emscripten-forge),
                        run in the session's Python; Kernel.Python reaches the same one
  %install-python PKG   install Python packages from emscripten-forge (e.g. numpy)
  %model [Module ...]   class diagram of the module cells, %load files and the notebook's
                        definitions; %model modules: their imports; %model calls [fn]: which
                        function calls which (from fn); %model json: as data
  %reset                forget imports and declarations (= :clear)
  %deps on|off          show what each cell uses and what uses it (also effects through
                        shared handles like a Ref), and a graph in the side panel
  %reactive on|off      reactive notebook: changing a cell re-runs the cells depending on it
  %help                 this text
`;

export class PureScriptKernel extends BaseKernel implements IKernelHost {
  private _session: Session;
  private _plugins: IKernelPlugin[];
  /** open comms (from the frontend) and the plugin each one belongs to */
  private _comms = new Map<string, IKernelPlugin>();

  constructor(options: IPureScriptKernelOptions) {
    super(options);
    this._session = new Session({ assetsUrl: options.assetsUrl, files: options.files });
    this._plugins = (options.plugins ?? []).map(create => create(this));
  }

  // IKernelHost
  call(msg: object): Promise<any> {
    return this._session.call(msg);
  }

  sendComm(commId: string, data: object): void {
    // the message being handled (a comm message too, not only an execute request): parentHeader is only
    // set by execute requests, so a message sent while a comm opens would have no parent and be dropped
    this.handleComm('comm_msg', { comm_id: commId, data } as any, {}, [], this.parent?.header ?? this.parentHeader);
  }

  get ready(): Promise<void> {
    return this._session.ready;
  }

  dispose(): void {
    if (this.isDisposed) return;
    this._session.dispose();
    super.dispose();
  }

  /**
   * A line in the cell's output that is updated in place (update_display_data), e.g. a progress
   * bar; shown with the first update, at most every 150 ms (the last text always).
   */
  private _liveLine(): { update(text: string): void; finish(text: string): void } {
    const display_id = `purescript-progress-${Math.random().toString(36).slice(2)}`;
    let shown = false;
    let last = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let latest = '';
    const send = () => {
      timer = undefined;
      last = performance.now();
      const content = { data: { 'text/plain': latest }, metadata: {}, transient: { display_id } };
      if (shown) this.updateDisplayData(content);
      else this.displayData(content);
      shown = true;
    };
    return {
      update: (text: string) => {
        latest = text;
        if (timer) return;
        const wait = 150 - (performance.now() - last);
        if (wait <= 0) send();
        else timer = setTimeout(send, wait);
      },
      finish: (text: string) => {
        if (!shown && !timer) return;  // nothing was shown: no need for a final state
        if (timer) clearTimeout(timer);
        latest = text;
        send();
      }
    };
  }

  async kernelInfoRequest(): Promise<KernelMessage.IInfoReplyMsg['content']> {
    return {
      implementation: 'lite-fp-purescript',
      implementation_version: '0.2.0',
      language_info: {
        name: 'purescript',
        version: VERSION,
        mimetype: 'text/x-purescript',
        file_extension: '.purs',
        codemirror_mode: 'haskell'
      },
      protocol_version: '5.3',
      status: 'ok',
      banner: `PureScript ${VERSION} (purs repl compiled to WebAssembly). %help for help.`,
      help_links: [{ text: 'PureScript', url: 'https://www.purescript.org/' }]
    };
  }

  async executeRequest(
    content: KernelMessage.IExecuteRequestMsg['content']
  ): Promise<KernelMessage.IExecuteReplyMsg['content']> {
    await this.ready;
    const firstLine = content.code.split('\n', 1)[0].trim();
    for (const plugin of this._plugins) {
      const r = await plugin.magic?.(firstLine);
      if (r) return this._reply(r.error ? { status: 'error', ename: 'MagicError', evalue: r.error, traceback: [r.error] } : this._print(r.text ?? ''));
    }
    if (firstLine === '%help') return this._reply(this._print(HELP));

    // the cell, as plugins see it: JupyterLab sends the cell's id in the request's metadata
    const metadata = (this.parent?.metadata ?? {}) as Record<string, unknown>;
    const cellId = typeof metadata.cellId === 'string' ? metadata.cellId : undefined;
    const context = (cell: ICellInput): IInputContext => ({ ...cell, cellId, metadata });
    const result = await this._session.execute(content.code, {
      // the cell's name in compile errors, source maps and mapped runtime errors
      file: `cells/cell-${this.executionCount}.purs`,
      cwd: this.location,
      log: (text, name) => this.stream({ name, text }),
      display: data => this.displayData({ data: data as any, metadata: {}, transient: {} }),
      output: () => this._outputElement(),
      progress: this._liveLine(),
      deps: this._plugins.some(p => p.wantsDeps),
      before: async cell => {
        for (const plugin of this._plugins) {
          const refused = await plugin.beforeInput?.(context(cell));
          if (refused) return refused;
        }
        return undefined;
      },
      after: async (cell, r: IReplResult) => {
        for (const plugin of this._plugins) await plugin.afterInput?.(context(cell), r);
      }
    });
    if (result.status === 'error' && result.ename === 'UnknownMagic') {
      return this._reply({ ...result, evalue: `${result.evalue}; try %help`, traceback: [`${result.evalue}; try %help`] });
    }
    return this._reply(result);
  }

  private _print(text: string): ExecuteResult {
    this.stream({ name: 'stdout', text });
    return { status: 'ok' };
  }

  private _reply(result: ExecuteResult): KernelMessage.IExecuteReplyMsg['content'] {
    if (result.status === 'ok') return { status: 'ok', execution_count: this.executionCount, user_expressions: {} };
    const { ename, evalue, traceback } = result;
    this.publishExecuteError({ ename, evalue, traceback });
    return { status: 'error', execution_count: this.executionCount, ename, evalue, traceback };
  }

  /** An element in the cell's output: publish a RUN_MIME output and wait for its renderer. */
  private _outputElement(): Promise<HTMLElement> {
    const runId = `${this.id}-${this.executionCount}-${Math.random().toString(36).slice(2)}`;
    return new Promise(resolve => {
      runs.set(runId, resolve);
      this.displayData({ data: { [RUN_MIME]: { runId }, 'text/plain': '' }, metadata: {}, transient: {} });
      // no renderer picks it up (e.g. a console without ours): run without a visible output
      setTimeout(() => {
        if (runs.delete(runId)) resolve(document.createElement('div'));
      }, 5000);
    });
  }

  /** Tab completion: names, module names, directives, record fields. */
  async completeRequest(
    content: KernelMessage.ICompleteRequestMsg['content']
  ): Promise<KernelMessage.ICompleteReplyMsg['content']> {
    const { code, cursor_pos: cursor } = content;
    const lineStart = code.lastIndexOf('\n', cursor - 1) + 1;
    const empty = { matches: [], cursor_start: cursor, cursor_end: cursor, metadata: {}, status: 'ok' as const };
    if (code.trimStart().startsWith('%')) return empty;
    const { start, matches } = await this._session.complete(code.slice(lineStart, cursor));
    return matches.length ? { ...empty, matches, cursor_start: lineStart + start } : empty;
  }

  /** Shift+Tab: the type (or kind) of the name under the cursor. */
  async inspectRequest(
    content: KernelMessage.IInspectRequestMsg['content']
  ): Promise<KernelMessage.IInspectReplyMsg['content']> {
    const notFound = { status: 'ok' as const, found: false, data: {}, metadata: {} };
    const { code, cursor_pos: cursor } = content;
    const ident = /[\w'.]/;
    let start = cursor;
    let end = cursor;
    while (start > 0 && ident.test(code[start - 1])) start--;
    while (end < code.length && ident.test(code[end])) end++;
    const name = code.slice(start, end).replace(/^\.+|\.+$/g, '');
    if (!name || /^\d/.test(name)) return notFound;
    const text = await this._session.inspect(name);
    return text ? { status: 'ok', found: true, data: { 'text/plain': text }, metadata: {} } : notFound;
  }

  async isCompleteRequest(): Promise<KernelMessage.IIsCompleteReplyMsg['content']> {
    return { status: 'complete' };
  }

  async commInfoRequest(): Promise<KernelMessage.ICommInfoReplyMsg['content']> {
    return { status: 'ok', comms: {} };
  }

  inputReply(): void {}
  // comms: routed to the plugin that owns the target name
  async commOpen(msg: KernelMessage.ICommOpenMsg): Promise<void> {
    const plugin = this._plugins.find(p => p.commTarget === msg.content.target_name);
    if (!plugin) return;
    this._comms.set(msg.content.comm_id, plugin);
    plugin.commOpen?.(msg.content.comm_id, msg.content.data);
  }

  async commMsg(msg: KernelMessage.ICommMsgMsg): Promise<void> {
    this._comms.get(msg.content.comm_id)?.commMsg?.(msg.content.comm_id, msg.content.data);
  }

  async commClose(msg: KernelMessage.ICommCloseMsg): Promise<void> {
    this._comms.get(msg.content.comm_id)?.commClose?.(msg.content.comm_id);
    this._comms.delete(msg.content.comm_id);
  }
}
