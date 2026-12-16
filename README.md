# PureScript kernel for JupyterLite

> **This project is in an experimental stage.** It is developed with the assistance of different
> AI agents, mainly Claude Opus 5.5.
>
> Not released yet. BSD-3-Clause (see `LICENSE`). The built assets ship
> `THIRD-PARTY-LICENSES.txt` (compiler and Haskell libraries, wasi-libc, compiler-rt,
> PureScript packages, browser_wasi_shim); `repl-core/app-repl/Main.hs` adapts parts of
> PureScript's REPL code (`repl-core/LICENSE.purescript`).

A JupyterLite kernel that compiles PureScript in the browser: the REPL core of the real `purs`
compiler (0.15.17, `repl-core/`, built for wasm32-wasi with a GMP-free GHC) runs as a long-lived
instance in a web worker on `@bjorn3/browser_wasi_shim`; compiled code runs in an iframe in the
cell's output.

## Using it

Cells behave like `purs repl` (imports and declarations are kept; redefining replaces;
expressions are evaluated: Effect values run, other values are printed with Show):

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
| `%install PKG ...` | install packages (with dependencies) from the registry, versions from package set 87.0.0 |
| `%install-js NAME URL` | `import x from "NAME"` in `%%js` cells loads the ES module at URL |
| `%%js NAME` | the rest of the cell is the foreign module of module NAME |
| `%load PATH ...` | compile modules from files next to the notebook (`Foo.purs`, with `Foo.js` as its foreign module); a directory loads all `.purs` files in it, in dependency order |
| `%reset` | forget imports and declarations (`:clear`) |
| `%reactive on\|off\|status` | reactive mode (see below) |
| `%help` | help |

JS interop example (p5, drawn into the output):

```
%install-js p5 https://cdn.jsdelivr.net/npm/p5@2.4.0/lib/p5.esm.min.js
```
```js
%%js Sketch
import p5 from "p5";
export const circles = n => () => { new p5(s => { /* setup, draw */ }); };
```
```purescript
module Sketch where
import Prelude
import Effect (Effect)
foreign import circles :: Int -> Effect Unit
```
```purescript
import Sketch
circles 12
```

Available packages: the precompiled core set from package set 87.0.0 (`build-assets.mjs`):
prelude, console, effect, psci-support, arrays, ordered-collections, strings, lists, maybe,
either, tuples, transformers, foldable-traversable, integers, numbers, refs, random and their
dependencies (229 modules). Anything else in the package set: `%install`, e.g.
`%install datetime` (~7 s: fetch, SHA-256 check, compile) or `%install js-date` (packages with
JS FFI work). Installed packages last for the kernel session, as with `%pip install`; run the
`%install` cell again in a new session. The worker keeps each installed package in IndexedDB
(sources, compiled output, purs cache-db entries; keyed by compiler and package version), so
that takes ~3 s and needs neither network nor a package compile. Registry downloads are also
cached (Cache API).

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

## Debugging

- Compile errors name the cell: `at cells/cell-5.purs:2:5` is cell [5], line 2, column 5.
- Runtime errors are mapped back to PureScript with source maps, e.g.
  `at crash (purescript/$PSCI.js:30:31 [cells/cell-15.purs:5:33])`.
- In the browser's devtools (F12 → Sources) the cells appear as `cells/cell-N.purs`, module cells
  as `user/Name.purs`, `%%js` code as `purescript/Name.foreign.js`, library modules as their
  PureScript sources: breakpoints and stepping work there (JupyterLab's debugger panel does not,
  browsers offer no debugger API to the page).
- `Debug.spy` / `trace` (`%install debug`) print intermediate values as cell output.

## How it works

Values are **recomputed, not shared** between cells. The REPL keeps the *definitions* of earlier
cells; evaluating an expression compiles a module with those definitions plus the expression, and
the output iframe runs that whole module. So a cell does not read a value another cell left
behind, it recomputes it from the same code (as `purs repl` does, with a fresh node process per
evaluation). For pure code this is invisible; but expensive definitions are recomputed in every
cell that uses them, and live objects created while a cell runs (a p5 sketch, DOM elements, a
`Ref`, a WebSocket) exist only in that cell's output.

- `repl-core/`: purs-repl-core.wasm (see its README), purs repl's core as a wasm reactor.
- `src/kernel.ts`: sends a cell to the REPL core as one input (purs repl's parser splits it into
  imports, a declaration group, an expression); module cells and `%%js` cells compile modules.
  A failed input leaves the REPL state unchanged.
- `assets-src/worker.js`: loads `purs-repl-core.wasm` and `bundle.json` (core sources +
  precompiled `.psci_modules`) into an in-memory FS, instantiates the reactor once, `load`s the
  core set and imports Prelude (what purs repl's default `.purs-repl` does). User files get a
  real mtime: the shim reports 0 for all files (and its `Filestat` writes times at wrong offsets).
- `assets-src/registry.js`: package set resolution, tarball fetch + SHA-256 check against the
  registry metadata, gzip/tar unpacking — browser APIs only (also tested under node).
  `%install` adds the sources to the worker's FS and compiles; on errors it rolls back, on
  success the new packages go to IndexedDB (`commit`).
  Installed packages' JS is not in the static `output/`, so the kernel passes it to each run.
- `src/runner.ts`: a MIME renderer for `application/vnd.lite-fp.purescript-run+json`. The kernel
  registers the emitted JS for a run id and publishes only the id as display data (the JS stays
  out of the saved notebook); the renderer links it (core imports → static
  `output/`, foreign module → blob URL, npm names → import map) and runs `$main` in an iframe,
  forwarding `console.*` back to the kernel as stdout/stderr. Outputs saved from an earlier
  session are not re-run.
- The iframe is same-origin (it imports the core modules from the site), so cell code has the
  same access as the JupyterLite page, like the JavaScript kernel.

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

Versions are pre-releases for now: `package.json` has `0.1.0-alpha.1`, which becomes the Python
version `0.1.0a1` (tag `v0.1.0-alpha.1`). pip only installs pre-releases when asked:
`pip install --pre jupyterlite-purescript-kernel` or `pip install jupyterlite-purescript-kernel==0.1.0a1`.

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
| compiler worker ready (download, filesystem, precompiled core set, `import Prelude`) | ~4.6 s (local; was ~9 s before loading externs directly) |
| `purs-repl-core.wasm` / `bundle.json` | 24.0 / 12.9 MB raw |
| per cell (REPL input + run) | ~0.2–0.5 s; 18-cell check notebook 9 s (was 31 s) |

## Trademarks

"Jupyter" and "JupyterLite" are trademarks of LF Charities. This project is not affiliated with
or endorsed by Project Jupyter.
