# A GMP-free wasm32-wasi GHC 9.14 (native bignum backend), for building purs-repl-core.wasm
# without linking GMP (LGPL) into what we ship.
#
# ghc-wasm-meta only publishes native-bignum bindists for GHC's development branch (10.1, which
# the Haskell ecosystem does not build with yet), so this repackages the GHC 9.14 native-bignum
# install published as a release asset of github.com/jafonsor/purs-wasm. The tarball is a copy
# of a Nix store path from another machine: its ELF binaries, wrapper scripts and lib/settings
# point at store paths that do not exist here. This derivation repoints them:
#   - ELF binaries: autoPatchelfHook (glibc, gmp*, elfutils, numactl, libffi)
#   - lib/settings: the wasi-sdk (C toolchain, wasm-ld) of our ghc-wasm-meta input
#   - wasm32-wasi-ghc wrappers: node and ghc-wasm-meta's npm deps, for Template Haskell
#   - lib/dyld.mjs, lib/post-link.mjs (Template Haskell runner, JSFFI post-linker): node
# * gmp here belongs to the compiler running on the build machine; programs it compiles use
#   the native bignum backend and contain no GMP (repl-core/build.sh checks this).
{ lib
, stdenv
, fetchurl
, autoPatchelfHook
, makeWrapper
, coreutils
, gmp
, elfutils
, numactl
, libffi
, wasi-sdk
, nodejs
, npm-deps
}:

stdenv.mkDerivation rec {
  pname = "wasm32-wasi-ghc-native";
  version = "9.14.1.20261012";

  src = fetchurl {
    url = "https://github.com/jafonsor/purs-wasm/releases/download/v0.15.16-1/ghc-wasm-native-x86_64-linux.tar.xz";
    hash = "sha256-AmKpcCRRkD8MdJ6l7yvTDjJ9GzwgXm7iKECCYR70EdA=";
  };
  # the tarball has bin/ and lib/ at its top level
  sourceRoot = ".";

  nativeBuildInputs = [ autoPatchelfHook makeWrapper ];
  buildInputs = [ gmp elfutils numactl libffi stdenv.cc.cc.lib ];

  dontConfigure = true;
  dontBuild = true;
  dontStrip = true;

  installPhase = ''
    runHook preInstall
    mkdir -p $out
    cp -r bin lib $out/
    chmod -R u+w $out

    # the C toolchain GHC calls (clang, wasm-ld, llvm-ar, ...), and the wasi-sdk's C++ library
    # (package system-cxx-std-lib); the binary package.cache is rebuilt in postFixup
    for f in $out/lib/settings $out/lib/package.conf.d/system-cxx-std-lib-1.0.conf*; do
      substituteInPlace $f \
        --replace-fail /nix/store/9145g10b079q0wzva0yjxza68y3sllg6-wasi-sdk ${wasi-sdk}
    done

    # Template Haskell and the JSFFI post-linker are node scripts
    sed -i -E \
      -e '1s|/nix/store/[a-z0-9]+-coreutils-[^/]+/bin/env|${coreutils}/bin/env|' \
      -e '1s|/nix/store/[a-z0-9]+-nodejs-[^/ ]+/bin/node|${nodejs}/bin/node|' \
      $out/lib/dyld.mjs $out/lib/post-link.mjs

    # the wrappers pointed at the original machine's node/npm deps: make new ones
    rm $out/bin/wasm32-wasi-ghc $out/bin/wasm32-wasi-ghc-${version} $out/bin/ghc-wasm-native-set-wasi-sdk
    for name in wasm32-wasi-ghc wasm32-wasi-ghc-${version}; do
      makeWrapper $out/bin/.wasm32-wasi-ghc-wrapped $out/bin/$name \
        --prefix PATH : ${lib.makeBinPath [ nodejs ]} \
        --set-default NODE_PATH ${npm-deps}/lib/node_modules/@haskell-wasm/ghc-wasm-npm-deps/node_modules
    done
    runHook postInstall
  '';

  # ghc-pkg runs here only after autoPatchelfHook (fixupPhase) has repointed it
  postFixup = ''
    $out/bin/wasm32-wasi-ghc-pkg recache
  '';

  # no store path of the original machine may survive (runs after fixupPhase); then a smoke
  # test: the compiler starts and knows its package database
  doInstallCheck = true;
  installCheckPhase = ''
    if grep -rla -E '/nix/store/(9145g10b079q0wzva0yjxza68y3sllg6|5kcc5rnag7yymmsr6yqs7993xpdqs62w|6pbqx8mm42imp8ns6d4lwzy7vxcyrky5|1sr8rmx4v0v994lkbzhwc1f0qr1gxxs9|mvfl7xp8zaqy2s256jgvhzs0g3mphdg9)' \
         $out/bin/wasm32-wasi-ghc $out/lib/settings $out/lib/*.mjs $out/lib/package.conf.d; then
      echo "stale store paths left" >&2
      exit 1
    fi
    $out/bin/wasm32-wasi-ghc --version
    $out/bin/wasm32-wasi-ghc-pkg list --simple-output | grep -q ghc-bignum
  '';

  meta = {
    description = "wasm32-wasi GHC 9.14 with the native bignum backend (no GMP)";
    license = lib.licenses.bsd3;
    platforms = [ "x86_64-linux" ];
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
}
