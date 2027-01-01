# Reactive notebooks: jupyterlab-reactive's protocol

Reactive notebooks come from the JupyterLab extension
[jupyterlab-reactive](https://github.com/mmesch/jupyterlab-reactive) (its
[PROTOCOL.md](https://github.com/mmesch/jupyterlab-reactive/blob/main/PROTOCOL.md)). It plans the
runs, marks stale cells and draws the cell graph, the same way for every language. This kernel
only reports facts about its cells: `protocol.ts`, a kernel plugin (`src/plugins.ts`) for the comm
`jupyterlab_reactive`.

## What the kernel reports

- `supplies: facts`, naming rule `unique`: every name is defined by one cell; a cell that would
  define a name another cell defines is refused before it compiles.
- Per code cell: the names it `defines` and `uses`, `global` (it imports or defines instances:
  every later cell may depend on it), `effectful` (an `Effect`/`Aff` expression or a `x <- action`
  binding; module cells count as effectful and global), `handles` (values of an opaque foreign type
  it touches, such as a `Ref`: effectful cells sharing a handle are ordered by the extension).
- Facts come from the source first (the REPL core's parse-only `analyze` request: names, imports,
  instances) and again after each run, from the compiled cell (effects, handles), all from the
  compiler (`repl-core/app-repl/Deps.hs`), not from regexes.
- Deleting a cell drops its definitions from the REPL (`forget`).
- `%reactive on|off` sends the mode to the extension. Without jupyterlab-reactive, `%reactive`
  and `%deps` say where reactive notebooks come from.

While the extension isn't connected the plugin's hooks return at once and the REPL core is not
asked for dependency analysis.

End-to-end checks with this kernel are in jupyterlab-reactive (`test/e2e/run.mjs … purescript`).
