# Reactive notebooks

Opt-in (`%reactive on`; the mode is saved in the notebook's metadata). The notebook becomes a
dependency graph of cells: changing a cell re-runs the cells that depend on it, so the outputs
always follow the code, not the order cells happened to run in.

## Semantics

1. A cell **defines** names (values, types, constructors, classes, operators) and **uses** names.
   Both come from the compiler (`repl-core/app-repl/Deps.hs`), not from regexes.
2. Cell A feeds cell B if B uses a name A defines. A name may be defined by **one cell only**
   (a second definition is refused); **cycles** between cells are refused.
3. After a cell runs, the cells it affects run **in dependency order** (not notebook order):
   - **pure** cells (definitions, non-Effect expressions) are re-run automatically: the compiler
     guarantees they have no side effects;
   - **Effect/Aff** expressions are marked **stale** (orange bar, dimmed output) and keep their
     old output until you run them: they may do things that should not repeat silently
     (requests, counters, random numbers, timers).
4. Imports and instances have no name to depend on: when a cell's **imports change** or it
   defines **instances**, every cell not upstream of it is affected (conservative; recomputing
   pure cells is safe). Re-running a cell with unchanged imports affects only its name users.
5. **Effects through a shared handle**: when an Effect cell runs, the Effect cells after it that
   touch the same handle (a value of an opaque foreign type, e.g. a `Ref`: the dependency view's
   effect edges, `view.ts`) go stale: `Ref.modify (_ + 1) counter` makes a later
   `Ref.read counter` stale.
6. **Deleting** a cell drops its definitions from the REPL; the cells that used them go stale.

Cells enter the graph when they run in reactive mode (run all cells once after `%reactive on`).

## Structure

| File | Role |
|---|---|
| `repl-core/app-repl/Deps.hs` | defined/used names, imports, instances (from the AST) and Effect detection (from the compiled type); only computed when a request asks for it |
| `graph.ts` | the dependency graph: conflicts, cycles, affected cells in order (pure, unit-tested: `test/graph.test.mjs`) |
| `kernel.ts` | kernel plugin (`src/plugins.ts`): `%reactive`, checks before a cell compiles, propagation after it ran, deleted cells; talks to the frontend over the comm `purescript.reactive` |
| `view.ts` | the dependency view's edges (names; effects through shared handles) and layout (pure, unit-tested: `test/view.test.mjs`) |
| `depsview.ts` | the dependency view (`%deps on`): the line under each cell, highlighting, the side panel graph |
| `frontend.ts` | JupyterLab plugin `jupyterlite-purescript-kernel:reactive`: opens the comm, re-runs cells, marks stale ones, keeps the mode in the notebook metadata |

Off (the default) it costs nothing measurable: the kernel plugin's hooks return immediately and
the REPL core is not asked for dependency analysis. A site can leave the feature out entirely
with `disabledExtensions: ["jupyterlite-purescript-kernel:reactive"]` in `jupyter-lite.json`;
`%reactive on` then says that the frontend part is missing.

End-to-end check: `node test/reactive.mjs http://localhost:8001` (site built with
`test/notebooks`).
