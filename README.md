# PureScript kernel for JupyterLite

> **This project is in an experimental stage.** It is developed with the assistance of different
> AI agents, mainly Claude Opus 5.5.
>
> On PyPI since 0.1.0; as a 0.x version it may still change between releases (see
> `CHANGELOG.md`). BSD-3-Clause (see `LICENSE`). The built assets ship
> `THIRD-PARTY-LICENSES.txt` (compiler and Haskell libraries, wasi-libc, compiler-rt,
> PureScript packages, browser_wasi_shim); `repl-core/app-repl/Main.hs` adapts parts of
> PureScript's REPL code (`repl-core/LICENSE.purescript`).

A JupyterLite kernel that compiles PureScript in the browser: the REPL core of the real `purs`
compiler (0.15.17, `repl-core/`, built for wasm32-wasi with a GMP-free GHC) runs as a long-lived
instance in a web worker on `@bjorn3/browser_wasi_shim`; compiled code runs in one hidden page
per kernel session, so values computed by a cell are kept for later cells, as in a JavaScript
kernel.

## Install

For your own JupyterLite site (JupyterLite 0.8, JupyterLab 4.6):

```sh
pip install jupyterlite-purescript-kernel
jupyter lite build
```

The site then has a PureScript kernel; nothing else to configure. The compiler and the core
packages are part of the package (about 9 MB); further packages come from the PureScript registry
when a notebook installs them (`%install`).

## Using it

Cells behave like `purs repl` (imports and declarations are kept; redefining replaces;
expressions are evaluated: Effect values run, other values are printed with Show), except that
values are computed once (see [Values are kept](#values-are-kept)):

```purescript
import Data.Array (range)

square :: Int -> Int
square x = x * x

map square (range 1 10)
```

purs repl directives work: `:type EXPR`, `:kind TYPE`, `:browse MODULE`, `:show import`,
`:show loaded`, `:clear`.

Module cells: a cell starting with `module Name where` is compiled as a module and can be
imported by other cells; `%%js Name` gives it a foreign module (for `foreign import`s).

| | |
|---|---|
| `%install PKG ...` | install packages (with dependencies) from the registry, versions from package set 87.0.0; a progress line shows downloads and compiled modules |
| `%install-js NAME URL` | `import x from "NAME"` in `%%js` cells loads the ES module at URL |
| `%%js NAME` | the rest of the cell is the foreign module of module NAME |
| `%load PATH ...` | compile modules from files next to the notebook (`Foo.purs`, with `Foo.js` as its foreign module); a directory loads all `.purs` files in it, in dependency order |
| `%%python` | the rest of the cell is Python, run in the session's Python (see [Python](#python)) |
| `%install-python PKG ...` | install Python packages from emscripten-forge (e.g. numpy) |
| `%model [Module ...]` | the structure of module cells, `%load` files and the notebook's definitions as a class diagram; `%model modules`: their imports; `%model calls [fn]`: the call graph; `%model json`: as data (see below) |
| `%reset` | forget imports and declarations (`:clear`) |
| `%reactive on\|off\|status` | reactive mode (see below) |
| `%deps on\|off\|status` | dependency view (see below; also the command "Show PureScript Cell Dependencies") |
| `%help` | help |

Editing: **Tab** completes names in scope (from imports and earlier cells), names of a module
after its alias (`Ref.mo`), module names after `import` (also core modules not loaded yet),
directives after `:`, and record fields after a record-typed name (`person.na`, from its type).
**Shift+Tab** shows the type of the name under the cursor (or its kind, for a type).

JS interop example (p5, drawn into the cell's output, which `Kernel.Output.element` returns):

```
%install-js p5 https://cdn.jsdelivr.net/npm/p5@2.4.0/lib/p5.esm.min.js
```
```js
%%js Sketch
import p5 from "p5";
export const circles = parent => n => () => {
  const sketch = new p5(s => { /* setup, draw */ }, parent);
  return () => sketch.remove();  // stops the sketch
};
```
```purescript
module Sketch where
import Prelude
import Effect (Effect)
import Web.HTML.HTMLElement (HTMLElement)
foreign import circles :: HTMLElement -> Int -> Effect (Effect Unit)
```
```purescript
import Sketch
import Kernel.Output (element, onCleanup)

do
  el <- element
  stop <- circles el 12
  onCleanup stop
```

`onCleanup` runs its action when the output goes away (the cell runs again, its output is
cleared, the notebook is closed), so a re-run does not leave the old sketch running. Halogen the
same way, instead of `awaitBody`:

```purescript
main = HA.runHalogenAff do
  el <- liftEffect element
  io <- runUI component unit el
  liftEffect (onCleanup (launchAff_ io.dispose))
```

Call `element` and `onCleanup` when the cell starts, before the first asynchronous step.

Available packages: the precompiled core set from package set 87.0.0 (`build-assets.mjs`):
prelude, console, effect, psci-support, arrays, ordered-collections, strings, lists, maybe,
either, tuples, transformers, foldable-traversable, integers, numbers, refs, random, web-html,
aff, debug, record, foreign-object, argonaut-core, argonaut-codecs, fetch, js-promise-aff, canvas,
now, js-timers and their dependencies (datetime, js-date, web-dom, web-events, ...), plus the
kernel's `Kernel.Output` and `Kernel.Python`. Anything else in the package set: `%install`, e.g. `%install colors` (~3 s: fetch,
SHA-256 check, compile) or `%install halogen` (~27 s, 13 packages; packages with JS FFI work). Installed packages last for the kernel session, as with `%pip install`; run the
`%install` cell again in a new session. The worker keeps each installed package in IndexedDB
(sources, compiled output, purs cache-db entries; keyed by compiler and package version), so
that takes ~3 s and needs neither network nor a package compile. Registry downloads are also
cached (Cache API).

## Python

The kernel session has a Python too: CPython with packages from
[emscripten-forge](https://github.com/emscripten-forge/recipes) (numpy, scipy, pandas, ...), through
[pyjs](https://github.com/emscripten-forge/pyjs), loaded from jsDelivr when Python is first used
(`%install-js pyjs URL` replaces the pinned version). `%%python` cells and the `Kernel.Python`
module use the same interpreter, so values pass between them:

```
%install-python numpy
```
```python
%%python
import numpy as np
xs = np.arange(5.0) ** 2
```
```purescript
import Kernel.Python as Py

py <- Py.python
(Py.getAs py "xs" :: Effect (Array Number))       -- [0.0,1.0,4.0,9.0,16.0]
Py.set py "person" { name: "Ada", born: 1815 }    -- a dict in Python
stats <- (Py.evalAs py "{'mean': float(np.mean(xs)), 'n': len(xs)}" :: Effect { mean :: Number, n :: Int })
```

- To Python (`set`): numbers, strings, booleans as they are, arrays → list, records → dict,
  functions → callables (`mkFn2`, `mkEffectFn1`, ... for several arguments or effects).
- From Python (`eval`, `get` as `Foreign`; `evalAs`, `getAs` typed with `FromPython`): lists,
  tuples and numpy arrays (typed arrays) as `Array`, dicts as records, None as `Nothing`. A value
  that does not fit the type is an error that says what was found.
- Python errors show the traceback; the summary is its last line.
- The interpreter belongs to the kernel session: a restart starts a new one, and each notebook has
  its own. Downloaded packages are cached by the browser, so later starts are faster (cold: ~3 s
  for Python, ~3 s for numpy).

## Dependency view

`%deps on` (or the command palette: "Show PureScript Cell Dependencies") shows how cells depend
on each other; the setting is saved in the notebook. Run the cells once so their dependencies
are known.

- Under each cell: what it uses and from which cell (`uses counter ← [3]`), which cells use it
  (`used by [5] [8]`), effect order (`⚡ counter after [5]`). Cell numbers are links.
- Selecting a cell highlights the cells it depends on (blue) and the cells that depend on it
  (green).
- The side panel draws the graph: groups of connected cells from top to bottom, ⚡ for effects,
  dashed edges for effect dependencies; clicking a node selects the cell.

Names alone miss effects: after `counter <- Ref.new 0`, the cells `Ref.modify (_ + 1) counter`
and `Ref.read counter` both only use `counter`, but the second depends on the first's effect.
The compiler marks *handles*, values of an opaque foreign type (`Ref`, `STRef`, `Python`, DOM
elements, ...); effectful cells that touch the same handle, directly or through a definition that
uses it (`tick = Ref.modify_ (_ + 1) counter`), are linked in notebook order (dashed edges).
Effects without a shared name (console, network, global JS state) cannot be seen; those cells are
only marked ⚡.

## Model: structure as diagrams

PureScript as a design language: `%model` draws the structure of the module cells, the `%load`ed
modules and the notebook's own definitions (as module `Notebook`) as a Mermaid class diagram,
which JupyterLab renders: data types with their constructors, type synonyms (records with their
fields), type classes as interfaces with their members, the functions of each module with their
signatures as written, and arrows for what refers to what (instances of the notebook's own
classes as "implements"). `%model Shop` limits it to some modules, `%model modules` draws the
imports, `%model calls` which top-level function calls which (`%model calls checkout`: what
`checkout` reaches; from the compiler's CoreFn, calls into libraries left out), and `%model json`
gives the same structure as data, e.g. to generate code or interfaces
in another language. It comes from the compiler's interface files (the REPL core's `model`
request), so it is always what the compiler sees.

## Modules in files

Instead of module cells, modules can live in files next to the notebook, edited with JupyterLite's
editor: `src/Circles.purs` and its foreign module `src/Circles.js` (the purs/spago convention).
`%load src/Circles.purs` (or `%load src` for a whole directory) compiles them; cells then
`import Circles`. After editing a file, run the `%load` cell again. Errors and source maps name
the file (`files/src/Circles.purs`).

Note: when a site is built, `jupyter lite build` leaves out content folders named `lib`,
`build`, `dist`, `envs` and a few others; `src` is fine.

## Reactive notebooks

`%reactive on` turns a notebook into a dependency graph of cells: changing a cell re-runs the
pure cells that depend on it (in dependency order) and marks `Effect`/`Aff` cells stale
instead of re-running them. Every name is defined by one cell; cycles are refused. Details:
[src/reactive/README.md](src/reactive/README.md).

## Without Jupyter: the library

The same compiler and runtime work in any web page (`src/lib.ts`; the kernel is a thin adapter
around it, `src/kernel.ts`). `npm run build:web` (after `./build.sh`) writes `dist-web/`:
`purescript.js` (20 KB) and `purs/` (the compiler and the precompiled core set).

```js
import { createSession } from './purescript.js';

const ps = await createSession({ assetsUrl: new URL('./purs/', import.meta.url) });
await ps.execute('import Data.Array (range)\n\nsquares = map (\\x -> x * x) (range 1 10)');
await ps.execute('squares', { log: text => console.log(text) });   // [1,4,9,...]
```

`execute` takes anything a notebook cell takes (declarations, expressions, `x <- action`,
`:type`, module cells, `%install`, `%%js`, `%%python`, `%model`, ...) and returns
`{ status: 'ok' }` or `{ status: 'error', ename, evalue, traceback }`. What a cell produces goes to
callbacks: `log` (text), `display` (rich output by MIME type), `output` (the element
`Kernel.Output.element` draws into), `progress` (the `%install` line). `complete(line)` and
`inspect(name)` give completions and types. `examples/playground.html` is a small playground
built on it (serve the repository root, open `/examples/playground.html`); `test/library.mjs`
tests it.

## AI assistants

`skills/purescript-notebook/SKILL.md` teaches an AI assistant how this kernel works (cells,
magics, packages, output, interop, common type errors). JupyterLite AI reads skills from the
site's or project's files: copy the folder to `_agents/skills/purescript-notebook/` in the
contents.

## Debugging

- Compile errors name the cell: `at cells/cell-5.purs:2:5` is cell [5], line 2, column 5.
- Runtime errors are mapped back to PureScript with source maps, e.g.
  `at crash (purescript/$PSCI.js:30:31 [cells/cell-15.purs:5:33])`.
- In the browser's devtools (F12 → Sources) the cells appear as `cells/cell-N.purs`, module cells
  as `user/Name.purs`, `%%js` code as `purescript/Name.foreign.js`, library modules as their
  PureScript sources: breakpoints and stepping work there (JupyterLab's debugger panel does not,
  browsers offer no debugger API to the page).
- `Debug.spy` / `trace` (module `Debug`, precompiled) print intermediate values as cell output.

## Values are kept

A cell's definitions are evaluated once, when the cell runs, and later cells use the values (unlike
`purs repl`, which recomputes all definitions for every expression). `x <- action` runs an
Effect, or an Aff until it completes, and keeps its result as `x` (an action in another monad,
like `pure`, runs as an Effect). State lives on too: a `Ref` created in one cell
(`counter <- Ref.new 0`) is the same `Ref` in the next.

```purescript
counter <- Ref.new 0
```
```purescript
Ref.modify (_ + 1) counter     -- 1, 2, 3, ... each time the cell runs
```

- Each declaration group becomes a module `PSCI.CellN` that imports the session's imports
  (including earlier cells); the kernel evaluates it once in the session's runtime page. An
  expression compiles to a module importing those, so evaluating it computes only itself.
- A redefinition is used by the cells after it; code defined earlier keeps what it was built with
  (`f y = x + y`, then `x = 100`: `f` still uses the old `x`, as in ghci). In reactive mode the
  cells that depend on a redefinition are re-run instead. A definition also wins over imports
  (`map = 3` hides Prelude's `map`).
- `x <- action` becomes a module with the action, which the kernel runs, and a cell module with
  `foreign import x :: Result` whose foreign module takes the result from the kernel. In reactive
  mode such cells count as effectful: they are marked stale, not re-run.
- An instance for a type of an earlier cell would be an orphan in a module of its own: it is
  compiled together with that cell's declarations, which are then evaluated again.
- Code that shows something draws into its cell's output (`Kernel.Output.element`). What it
  starts (timers, a p5 draw loop, a Halogen app) keeps running until its `onCleanup` action runs,
  or until the kernel restarts.

## How it works

- `repl-core/`: purs-repl-core.wasm (see its README), purs repl's core as a wasm reactor.
- `src/kernel.ts`: sends a cell to the REPL core as one input (purs repl's parser splits it into
  imports, a declaration group, an expression); module cells and `%%js` cells compile modules.
  A failed input leaves the REPL state unchanged.
- `assets-src/worker.js`: loads `purs-repl-core.wasm` and `bundle.json` (core sources +
  precompiled `.psci_modules` + each module's imports) into an in-memory FS and instantiates the
  reactor once. Interfaces (externs) of core modules are loaded on demand: at startup what
  `import Prelude` and the REPL need, later the modules an input imports, with their imports
  (startup does not grow with the core set). User files get a real mtime: the shim reports 0 for
  all files (and its `Filestat` writes times at wrong offsets).
- `assets-src/registry.js`: package set resolution, tarball fetch + SHA-256 check against the
  registry metadata, gzip/tar unpacking — browser APIs only (also tested under node).
  `%install` adds the sources to the worker's FS and compiles; on errors it rolls back, on
  success the new packages go to IndexedDB (`commit`).
  Installed packages' JS is not in the static `output/`; the kernel keeps it for linking.
- `src/runtime.ts`: the session's runtime, a hidden same-origin iframe. It links modules (core
  imports → static `output/`, others → blob URLs, npm names in foreign modules → the
  `%install-js` URLs) once per module text, so a module is evaluated once; runs cell modules and
  `$main`; sends `console.*` and errors to the running cell. A kernel restart removes it (and
  everything still running in it).
- `src/runner.ts`: a MIME renderer for `application/vnd.lite-fp.purescript-run+json`: the
  element in the cell's output that `Kernel.Output.element` returns. The saved notebook holds only
  a run id; outputs saved from an earlier session are not re-run.
- The runtime page is same-origin, so cell code has the same access as the JupyterLite page (and
  can draw into the notebook), like the JavaScript kernel.

## Demo site (GitHub Pages)

`.github/workflows/deploy.yml` builds `site/` on every push to `main` and deploys it to GitHub
Pages. CI does not build the REPL core: `scripts/fetch-repl-core.sh` downloads
`purs-repl-core.wasm` from the GitHub release named in `repl-core/RELEASE` and checks it against
`repl-core/purs-repl-core.wasm.sha256`. After rebuilding it locally (`repl-core/build.sh`), upload
it (with `repl-core/purs-repl-core.licenses.txt`) as a new release and update both files.

## Releasing (PyPI)

`.github/workflows/release.yml` builds the wheel and sdist (the prebuilt extension with the
compiler wasm and the core set), smoke-tests the wheel in a clean environment, and publishes with
PyPI trusted publishing:

- run it by hand (Actions → Release → Run workflow): publishes to **TestPyPI**, a dry run;
- push a tag `v<version>` matching `version` in `package.json`: publishes to **PyPI**.

Versions: `version` in `package.json` (`0.1.0`, tag `v0.1.0`) is also the Python version. A
pre-release (`0.2.0-alpha.1`, Python `0.2.0a1`, tag `v0.2.0-alpha.1`) is installed by pip only
when asked (`pip install --pre ...` or the exact version). Before tagging, add the release to
`CHANGELOG.md`.

Once, on pypi.org and test.pypi.org: add this repository as a trusted publisher of the project
`jupyterlite-purescript-kernel` (workflow `release.yml`, environments `pypi` / `testpypi`).

## Build

Toolchain: `nix run .#fpwasm-dev` (FHS shell: wasm GHC, node, chromium, micromamba, ...). In it:

```sh
micromamba create -y -f environment.yml && micromamba activate jupyterlite-purescript
npm install
repl-core/build.sh                 # purs-repl-core.wasm (~30 min the first time; see repl-core/README.md)
./build.sh                         # tsc, labextension bundle (@jupyter/builder), assets
node --test test/                  # registry tests (network)
cd site && jupyter lite build && python3 ../scripts/serve.py _output   # http://localhost:8000
```

`build-assets.mjs` needs `repl-core/build/purs-repl-core.wasm` and caches the core set compiled
with it in `assets/` (delete it after changing the package list or the compiler: externs are
tied to the compiler version).

Headless check (runs every cell, prints outputs, counts canvases):

```sh
RUN_EACH=1 node test/run-notebook.mjs \
  'http://localhost:8000/lab/index.html?path=kernel-checks.ipynb'
```

## Sizes and timings (local server, headless Chromium)

| | |
|---|---|
| compiler worker ready (download, filesystem, interfaces of the modules `import Prelude` needs) | ~0.9–1.5 s (local; core interfaces load on demand) |
| `purs-repl-core.wasm` / `bundle.json` | 24.4 / 16.2 MB raw, 2.7 / 1.3 MB brotli |
| Halogen counter: `%install halogen` / first run | ~30 s / ~1 s |
| per cell (REPL input + run) | ~0.05–0.3 s, also with large packages installed; 18-cell check notebook 2.8 s |

## Credits

The kernel's icon is the PureScript logo by Gareth Hughes (2014), from
https://github.com/purescript/logo, licensed under the Creative Commons Attribution 4.0
International license (CC BY 4.0, https://creativecommons.org/licenses/by/4.0/). Changes: cropped
to the symbol on the dark background; the drawing itself is unchanged. See `src/logo.ts`.

## Trademarks

"Jupyter" and "JupyterLite" are trademarks of LF Charities. This project is not affiliated with
or endorsed by Project Jupyter; nor by the PureScript project, whose logo it uses as its icon
(see Credits).
