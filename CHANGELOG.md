# Changelog

## Unreleased

- **Reactive notebooks come from [jupyterlab-reactive](https://github.com/mmesch/jupyterlab-reactive)**,
  which works the same way for every kernel. The kernel speaks its protocol: the names each cell
  defines and uses, imports and instances, effects and shared handles, all from the compiler;
  a second definition of a name is refused. Comm messages outside executions now get a parent.
- The kernel's own reactive mode and dependency view are removed: the JupyterLab plugin
  `jupyterlite-purescript-kernel:reactive`, the comm `purescript.reactive`, the kernel plugin
  behind it, and `%deps` (jupyterlab-reactive's **Graph** and **Dependencies** toolbar buttons
  show the same). Without jupyterlab-reactive, `%reactive` and `%deps` say where reactive
  notebooks come from.
- The demo site installs jupyterlab-reactive; its notebooks use the toolbar instead of `%deps on`.
  It also installs [jupyterlab-mobile](https://github.com/mmesch/jupyterlab-mobile), a touch
  layout that switches itself on on phones.
- Fewer dependencies: `@jupyterlab/apputils`, `@jupyterlab/cells` and `@jupyterlab/notebook`
  are no longer needed.

## 0.1.0

The first release. A JupyterLite kernel for PureScript: the REPL core of the PureScript compiler
(purs 0.15.17, package set 87.0.0) runs as WebAssembly in the browser; compiled code runs as
JavaScript in one page per kernel session.

- **Cells like `purs repl`**: imports and declarations are kept, expressions are evaluated,
  `:type`, `:kind`, `:browse` and the other directives work. Values are computed once and kept
  for later cells; `x <- action` keeps the result of an `Effect` or `Aff`.
- **Packages**: a precompiled core set (prelude, arrays, maps, strings, effects, aff, web-html,
  argonaut, fetch, canvas, ...); `%install` fetches anything else in the package set from the
  PureScript registry, checks it and compiles it in the browser, with a progress bar. Installed
  packages are cached in the browser.
- **Output and interop**: code draws into its cell's output (`Kernel.Output.element`,
  `onCleanup`), e.g. canvases, p5 or Halogen apps. Module cells with `%%js` foreign modules,
  `%install-js` for npm ES modules, `%load` for modules in files.
- **Python** in the same session (pyjs, packages from emscripten-forge): `%%python`,
  `%install-python`, `Kernel.Python` with values passed both ways.
- **Reactive notebooks** (`%reactive on`) and a **dependency view** (`%deps on`), including
  effects through shared handles like a `Ref`; colours readable on light and dark themes.
- **Design models**: `%model` draws class diagrams, module graphs and call graphs (Mermaid) or
  gives the structure as JSON.
- **Editing**: completion (names, modules, directives, record fields), types on Shift+Tab,
  compile errors naming the cell, runtime errors mapped back to PureScript with source maps.
- **Without Jupyter**: the same session as a library for web pages (`src/lib.ts`,
  `npm run build:web`, `examples/playground.html`; not on npm yet).
- **For AI assistants**: a skill (`skills/purescript-notebook/SKILL.md`) for JupyterLite AI and
  other agents.

Known limits:

- The REPL core is built with the GMP-free wasm GHC from jafonsor/purs-wasm's releases (a build
  tool, not shipped); building it with our own GHC build hangs in Template Haskell for now.
- Python (pyjs) is loaded from jsDelivr; `%install` needs the PureScript registry; both need the
  network.
- Effects without a shared name (console, network, global JS state) are not seen by the
  dependency view or reactive mode.
- Installed packages last for the kernel session (run the `%install` cell again; it is fast from
  the browser cache).

Pre-releases 0.1.0a1 to 0.1.0a6 led up to this version.
