---
name: purescript-notebook
description: Write and run PureScript in notebooks with the JupyterLite PureScript kernel (purs 0.15.17 in the browser). Use for any notebook whose kernel is PureScript, for cells with PureScript code, %install / %%js / %%python / %model / %reactive magics, drawing into cell outputs, or modelling a design in PureScript types.
---

# PureScript notebooks (jupyterlite-purescript-kernel)

The kernel runs the real PureScript compiler (purs 0.15.17, package set 87.0.0) in the browser.
Cells behave like `purs repl`, but values are computed once and kept, as in a JavaScript kernel.

## How cells work

- A cell holds imports, declarations, and optionally one expression at the end. No `module Main`,
  no `main`. `Prelude` is imported already.
- An expression is evaluated: a pure value is printed with `Show` (it needs a `Show` instance;
  records, arrays, `Maybe`, `Either` have one), an `Effect` value runs.
- `x <- action` runs an `Effect` or an `Aff` once and keeps the result as `x` for later cells.
  Use it for downloads, `Ref.new`, waiting: an `Aff` cannot be evaluated as a plain expression.
- Imports and definitions persist. A redefinition replaces the old one for later cells; code
  defined earlier keeps the old value (as in ghci).
- Each cell's declarations are one group. Put a data type, its instances, and a class with its
  instances in the same cell (instances in other cells would be orphans).
- Qualified names need an import: `import Data.Array as A`, then `A.length`. Writing
  `Data.Array.length` without importing fails.
- `:type expr`, `:kind Type`, `:browse Module`, `:show import` work as cells.
- `%reset` forgets everything (like `:clear`).

## Common type errors to avoid

- Number literals need a decimal point: `2.0`, not `2`, when a `Number` is expected. Convert with
  `Data.Int (toNumber, round, floor)`.
- Strings join with `<>`, not `+`. `show` turns values into strings.
- Records: `{ name: "Ada" }` builds one, `r.name` reads, `r { name = "X" }` updates;
  `_.name` is a field accessor function.
- `if` needs an `else`. Lambdas are `\x -> ...`.
- Ambiguous numeric code (e.g. a function used both as Int and Number) needs annotations.

## Packages

Precompiled (just import): prelude, console, effect, arrays, ordered-collections (Data.Map,
Data.Set), strings, lists, maybe, either, tuples, transformers (Control.Monad.State, ...),
foldable-traversable, integers, numbers (Data.Number: pi, sqrt, pow, ...), refs, random,
web-html, aff, debug (`Debug.spy`), record, foreign-object, argonaut-core, argonaut-codecs,
fetch, js-promise-aff, canvas (Graphics.Canvas), now, js-timers and their dependencies.

Anything else in package set 87.0.0: `%install name ...` in its own cell (e.g. `%install colors`,
`%install halogen`, ~30 s the first time, then cached in the browser). Run the `%install` cell
again in each new session.

## Showing things: draw into the cell's output

```purescript
import Kernel.Output (element, onCleanup)

do
  el <- element          -- an HTMLElement in this cell's output
  stop <- startSomething el
  onCleanup stop         -- runs when the output goes away (re-run, clear, close)
```

Call `element` and `onCleanup` at the start of the cell, before any asynchronous step.
Halogen: `HA.runHalogenAff do el <- liftEffect element; io <- runUI component unit el;
liftEffect (onCleanup (launchAff_ io.dispose))` instead of `awaitBody`.

## JavaScript (FFI)

A module cell and its foreign module, in two cells:

```
%%js Sketch
export const square = x => x * x;
export const logNow = msg => () => console.log(msg);   // an Effect is a function of no arguments
```

```purescript
module Sketch where

import Prelude
import Effect (Effect)

foreign import square :: Number -> Number
foreign import logNow :: String -> Effect Unit
```

Functions are curried (`a => b => ...`). Then `import Sketch` in another cell. npm packages:
`%install-js p5 https://cdn.jsdelivr.net/npm/p5@2.4.0/lib/p5.esm.min.js`, then `import p5 from "p5"`
in `%%js` cells (use a package's own ES module build; jsDelivr's `+esm` is sometimes broken).
Modules can also live in files: `%load src/Foo.purs` (with `src/Foo.js` as its foreign module).

## Python in the same session

`%install-python numpy`, then `%%python` cells. From PureScript:
`import Kernel.Python as Py`, `py <- Py.python`, `Py.set py "name" value` (records → dicts,
arrays → lists), `(Py.getAs py "xs" :: Effect (Array Number))`,
`(Py.evalAs py "expr" :: Effect { mean :: Number })`.

## Reactive notebooks and dependencies

- Reactive notebooks need the JupyterLab extension jupyterlab-reactive (installed on the demo
  site). `%reactive on`: running a cell runs what it needs first and the pure cells that depend on
  it, and marks Effect cells stale. Each name must be defined by exactly one cell; no cycles.
- Its toolbar buttons **Graph** (the cell graph) and **Dependencies** (what each cell uses and
  what uses it) replace the former `%deps on`.

## Design models

Model a system with module cells (types, type classes as interfaces, function signatures), then:
`%model` (Mermaid class diagram), `%model modules` (imports), `%model calls [fn]` (call graph),
`%model json [Module]` (the structure as data, e.g. to generate code in another language).

## Working method

1. Write small cells and run each one; read the error before changing code. Errors name the cell
   as `cells/cell-N.purs:line:column`.
2. Check types with `:type` when unsure, and add type signatures to top-level definitions.
3. Keep imports in the cell that first needs them, or in one import cell at the top.
4. For output beyond text, use `Kernel.Output.element` (canvas, p5, Halogen), not `document.body`.
