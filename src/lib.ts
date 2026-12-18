// PureScript in any web page, without Jupyter: the compiler (purs 0.15.17 as WebAssembly, in a
// worker) and a runtime where compiled code runs, kept between calls like a REPL session.
//
//   import { createSession } from './purescript.js';
//   const ps = await createSession({ assetsUrl: new URL('./purs/', import.meta.url) });
//   await ps.execute('map (_ * 2) [1, 2, 3]', { log: text => console.log(text) });  // [2,4,6]
//
// execute() takes what a notebook cell takes: PureScript (imports, declarations, an expression,
// `x <- action`, :type ...), module cells and the magics (%install, %install-js, %%js, %load,
// %model, %%python, %install-python, %reset). See ISessionOptions and IExecuteOptions.
import { Session, type ISessionOptions } from './session';

export { Session, VERSION } from './session';
export type { ExecuteResult, ICellInput, IExecuteOptions, IFileAccess, ISessionOptions } from './session';
export type { IModel } from './model';

/** A session whose compiler is ready. assetsUrl: the directory with worker.js and the assets. */
export async function createSession(options: Omit<ISessionOptions, 'assetsUrl'> & { assetsUrl: string | URL }): Promise<Session> {
  const session = new Session({ ...options, assetsUrl: new URL(String(options.assetsUrl), location.href).href });
  await session.ready;
  return session;
}
