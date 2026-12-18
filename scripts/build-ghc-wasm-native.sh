#!/usr/bin/env bash
# Build a GMP-free wasm32-wasi GHC 9.14 (native bignum backend) from source, following the
# building guide of ghc-wasm-meta (https://gitlab.haskell.org/haskell-wasm/ghc-wasm-meta):
# the ghc-9.14 branch of the haskell-wasm GHC fork (what ghc-wasm-meta's 9.14 flavour is built
# from), configured without in-tree GMP and built with the native_bignum flavour transformer.
#
#   scripts/build-ghc-wasm-native.sh WORK_DIR PREFIX [GHC_COMMIT]
#
# Needs (the flake's dev shell has them): a native GHC >= 9.10, cabal, alex, happy, python3, make,
# autoconf/automake (for ./boot), git, curl, and ghc-wasm-meta's wasi-sdk (with libffi-wasm) with
# wasm32-wasi-clang on PATH. Takes hours; the result is installed into PREFIX
# (PREFIX/bin/wasm32-wasi-ghc), the commit it was built from is in PREFIX/GHC_COMMIT.
#
# Not used yet: the GHC it builds compiles programs and simple Template Haskell, but building
# purs-repl-core with it hangs in the first modules whose Template Haskell needs large packages
# (aeson's deriveJSON, file-embed): GHC waits on its interpreter (dyld.mjs). Until that is solved,
# nix/ghc-wasm-native.nix stays the GHC used for purs-repl-core.
set -euo pipefail

work=${1:?work dir}
prefix=${2:?install prefix}
commit=${3:-}
repo=https://gitlab.haskell.org/haskell-wasm/ghc.git
jobs=${JOBS:-$(nproc)}
# hadrian flavour; CI leaves out the profiling libraries (+no_profiled_libs) to fit its time limit
flavour=${FLAVOUR:-release+native_bignum}

sdk=$(dirname "$(dirname "$(readlink -f "$(command -v wasm32-wasi-clang)")")")
export AR=$sdk/bin/llvm-ar
export CC=$sdk/bin/wasm32-wasi-clang
export CC_FOR_BUILD=cc
export CXX=$sdk/bin/wasm32-wasi-clang++
export LD=$sdk/bin/wasm-ld
export NM=$sdk/bin/llvm-nm
export OBJCOPY=$sdk/bin/llvm-objcopy
export OBJDUMP=$sdk/bin/llvm-objdump
export RANLIB=$sdk/bin/llvm-ranlib
export SIZE=$sdk/bin/llvm-size
export STRINGS=$sdk/bin/llvm-strings
export STRIP=$sdk/bin/llvm-strip
export CONF_CC_OPTS_STAGE2="-Wno-error=int-conversion -O3 -mcpu=lime1 -mreference-types -msimd128"
export CONF_CXX_OPTS_STAGE2="-fno-exceptions -Wno-error=int-conversion -O3 -mcpu=lime1 -mreference-types -msimd128"
export CONF_GCC_LINKER_OPTS_STAGE2="-Wl,--error-limit=0,--keep-section=ghc_wasm_jsffi,--keep-section=target_features,--stack-first,--strip-debug "
# as in the guide, but without --with-intree-gmp: the native bignum backend needs no GMP
configure_args="--target=wasm32-wasi --with-system-libffi"

mkdir -p "$work"
cd "$work"
if [ ! -d ghc/.git ]; then
  git clone --branch ghc-9.14 --recurse-submodules "$repo" ghc
fi
cd ghc
if [ -n "$commit" ]; then
  git checkout -q "$commit"
  git submodule update --init --recursive
fi
git rev-parse HEAD > "$work/GHC_COMMIT"
echo "building haskell-wasm/ghc $(cat "$work/GHC_COMMIT")"

[ -f configure ] || ./boot
./configure $configure_args
# hadrian pins a Hackage index state; an older local index would have no packages
cabal update
hadrian/build --flavour="$flavour" --docs=none -j"$jobs" binary-dist-dir

# install the binary distribution
bindist=$(ls -d _build/bindist/ghc-*-wasm32-wasi | head -1)
cd "$bindist"
# the bindist's configure: the host is this machine (CC is the wasm compiler, which would make it
# take the host for wasm too); libffi is already built in
./configure --prefix="$prefix" --host="$(cc -dumpmachine)" --target=wasm32-wasi
make install
cp "$work/GHC_COMMIT" "$prefix/GHC_COMMIT"
echo "installed into $prefix"
