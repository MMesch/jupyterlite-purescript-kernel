# purs-repl-core

The PureScript compiler's REPL (`purs repl`'s `Language.PureScript.Interactive`) as a wasm32-wasi
*reactor*: the host instantiates it once and calls the exported `repl_step` per request, so loaded
externs and the REPL state stay in memory. Each input compiles only the temporary `$PSCI` module
(~0.2–0.5 s in the browser, against 2–3 s for a full `make` per cell).

- `app-repl/Main.hs`: the entry point. Requests/responses are JSON files in the WASI FS
  (`repl/request.json` → `repl_step()` → `repl/response.json`): `load` (make modules),
  `input` (REPL input: imports, declarations, an expression, `:type`/`:kind`/`:browse`/...),
  `module` (a whole module with optional foreign JS). Unlike purs repl, declarations replace older
  ones with the same name (notebook cells are re-run).
- `prepare-sources.mjs`: adapts pristine upstream sources (purescript v0.15.17, cheapskate
  0.1.1.2) with a few anchored edits: drops the crypton/memory dependencies (`basement` does not
  build for wasm32) and makes `Make/Cache.hs` hash with the pure `SHA` package (SHA-512 as hex,
  the same `cache-db.json` format as native purs); drops happy from `build-tool-depends` (the
  parser is generated with a native happy); adds the `purs-repl-core` executable; exports the REPL
  state's constructor (`Interactive/Types.hs`, so `Main.hs` can skip recomputing the
  import/export environment of all modules on every change); adds one import that cheapskate
  needs with mtl 2.3. Everything else of purescript builds unchanged.
- `build.sh`: builds `build/purs-repl-core.wasm` (24 MB) with a **GMP-free** wasm GHC and fails
  if any GMP function ends up in the binary.
- `RELEASE`: the GitHub release CI downloads the wasm from (`scripts/fetch-repl-core.sh`).
- `licenses.mjs` (run by `build.sh`): licence texts of everything linked into the wasm (the
  Haskell packages of cabal's plan, GHC's boot libraries, wasi-libc, LLVM compiler-rt) →
  `purs-repl-core.licenses.txt`, committed next to the wasm's checksum.
- `LICENSE.purescript`: PureScript's notice; `app-repl/Main.hs` adapts parts of its
  `Interactive.hs` (BSD-3-Clause).
- `repl-node.mjs`: drives the reactor under node (used to precompile the core set; handy for tests).

GHC: a GMP-free (native bignum) wasm GHC 9.14, the flake package `ghc-wasm-native`
(`nix/ghc-wasm-native.nix`). The flake's shell (`nix run .#fpwasm-dev`) sets `WASM_GHC` to it.
ghc-wasm-meta publishes native-bignum bindists only for GHC's development branch (10.1; tested:
the ecosystem does not build with it yet, e.g. hashable), so the derivation repackages the GHC 9.14
native-bignum install from jafonsor/purs-wasm's `v0.15.16-1` release (pinned hash), used only as a
build tool: autoPatchelf for the ELF binaries, our ghc-wasm-meta's wasi-sdk in `lib/settings` and
the C++ package entry (+ `ghc-pkg recache`), node/npm deps for Template Haskell. The GMP in the
*compiler* binary is not shipped; `build.sh` checks the wasm has no GMP functions.

A full build takes ~30 min (all dependencies); after changing `Main.hs`, ~1 min.
