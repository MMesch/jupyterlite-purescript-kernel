// Kernel plugins: optional features (like reactive notebooks, src/reactive/) that hook into the
// kernel at a few points without the kernel knowing about them. With no plugin active a hook is
// an empty loop.

import type { Step } from './runtime';

/** Answer of the REPL core (repl-core/app-repl/Main.hs), plus worker fields. */
export interface IReplResult {
  ok: boolean;
  output?: string;
  errors?: string | null;
  js?: Record<string, Record<string, string | undefined>> | null;
  main?: string | null;
  log?: string;
  installed?: string[];
  /** what to do with the input's modules: evaluate cell modules, bind actions' results */
  steps?: Step[];
  /** dependency analysis (repl-core/app-repl/Deps.hs), when asked for */
  deps?: {
    defines: string[];
    uses: string[];
    imports: string[];
    instances: boolean;
    effectful: boolean;
    handles?: string[];
  } | null;
}

/** A cell being compiled. */
export interface IInputContext {
  /** JupyterLab sends the cell's id with each execute request */
  cellId?: string;
  /** the execute request's metadata (cellId, deletedCells, ...) */
  metadata: Record<string, unknown>;
  text: string;
  /** name of the input in errors and source maps */
  file: string;
  /** a REPL input, or a module cell */
  kind: 'input' | 'module';
}

/** What the kernel offers its plugins. */
export interface IKernelHost {
  /** a request to the compiler worker (assets-src/worker.js) */
  call(msg: object): Promise<any>;
  /** a message on a comm the frontend opened */
  sendComm(commId: string, data: object): void;
}

export interface IKernelPlugin {
  /** Handle a magic line (a cell's first line) if it is this plugin's; undefined otherwise. */
  magic?(line: string): Promise<{ text?: string; error?: string } | undefined>;
  /** whether the REPL core should return its dependency analysis with each input */
  readonly wantsDeps?: boolean;
  /** Before a cell compiles; an error message refuses the cell. */
  beforeInput?(ctx: IInputContext): Promise<string | undefined>;
  /** After a cell compiled and ran (also when it failed: check result.ok). */
  afterInput?(ctx: IInputContext, result: IReplResult): Promise<void>;
  /** comms the frontend opens with this target name go to this plugin */
  readonly commTarget?: string;
  commOpen?(commId: string, data: unknown): void;
  commMsg?(commId: string, data: unknown): void;
  commClose?(commId: string): void;
}

export type KernelPluginFactory = (host: IKernelHost) => IKernelPlugin;
