#!/usr/bin/env bash
# Build purs-repl-core.wasm: purescript 0.15.17 (adapted by prepare-sources.mjs) + app-repl/Main.hs,
# with a GMP-free wasm GHC (native bignum). Run inside fpwasm-dev.
#
#   ./build.sh                          # -> build/purs-repl-core.wasm
#
# WASM_GHC: bin dir of a GMP-free wasm GHC 9.14; the flake's shell sets it (the
# ghc-wasm-native package, nix/ghc-wasm-native.nix). The stock ghc-wasm-meta GHC links GMP
# and is not used for what we ship.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
ghc_bin=${WASM_GHC:?set WASM_GHC to the bin dir of a GMP-free wasm GHC (the flake shell does)}
build=$here/build
export LANG=C.UTF-8 LC_ALL=C.UTF-8

mkdir -p "$build"
cd "$build"

# sources: purescript at v0.15.17 (PURESCRIPT_SRC: a local clone of that tag, else cloned here) and
# cheapskate 0.1.1.2, adapted by prepare-sources.mjs
if [ ! -f purescript/.prepared ]; then
  rm -rf cheapskate
  rm -rf purescript
  if [ -n "${PURESCRIPT_SRC:-}" ]; then
    git -C "$PURESCRIPT_SRC" describe --tags --exact-match | grep -qx v0.15.17
    cp -r "$PURESCRIPT_SRC" purescript
  else
    git clone -q --depth 1 --branch v0.15.17 https://github.com/purescript/purescript purescript
  fi
  rm -rf purescript/.git
  curl -sfL https://hackage.haskell.org/package/cheapskate-0.1.1.2/cheapskate-0.1.1.2.tar.gz | tar xz
  mv cheapskate-0.1.1.2 cheapskate
  node "$here/prepare-sources.mjs" purescript cheapskate
  # prepare-sources drops happy from build-tool-depends (cabal would build it for wasm32)
  happy -agc purescript/src/Language/PureScript/CST/Parser.y \
    -o purescript/src/Language/PureScript/CST/Parser.hs
  rm purescript/src/Language/PureScript/CST/Parser.y
  touch purescript/.prepared
fi
mkdir -p purescript/app-repl
cp "$here"/app-repl/*.hs purescript/app-repl/

cat > cabal.project <<EOF
packages: purescript/purescript.cabal
          cheapskate
allow-newer: all
constraints: purescript -release
EOF

wasm32-wasi-cabal \
  --with-compiler="$ghc_bin/wasm32-wasi-ghc" \
  --with-hc-pkg="$ghc_bin/wasm32-wasi-ghc-pkg" \
  --with-hsc2hs="$ghc_bin/wasm32-wasi-hsc2hs" \
  build exe:purs-repl-core -j"$(nproc)"

wasm=$(find dist-newstyle -type f -name purs-repl-core.wasm | head -1)
cp "$wasm" purs-repl-core.wasm
# nothing of GMP may end up in what we ship
if wasm-objdump -x purs-repl-core.wasm | grep -q '__gmpn_'; then
  echo "purs-repl-core.wasm contains GMP functions: wrong GHC ($ghc_bin)" >&2
  exit 1
fi
ls -la purs-repl-core.wasm
# licence texts of everything linked into it (for the shipped third-party notices)
node "$here/licenses.mjs"
