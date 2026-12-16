{
  description = "Toolchain for the PureScript JupyterLite kernel (wasm GHC, purs, node, JupyterLite build env)";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    # GHC's wasm backend (wasm32-wasi-ghc/cabal, wasi-sdk, wasmtime, binaryen), prebuilt bindists
    ghc-wasm-meta.url = "gitlab:haskell-wasm/ghc-wasm-meta?host=gitlab.haskell.org";
    # purs, spago, purs-tidy, purs-backend-es as prebuilt binaries, all released versions
    purescript-overlay = {
      url = "github:thomashoneyman/purescript-overlay";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs = { self, nixpkgs, ghc-wasm-meta, purescript-overlay }:
  let
    system = "x86_64-linux";
    pkgs = nixpkgs.legacyPackages.${system};
    wasm = ghc-wasm-meta.packages.${system};
    ps = purescript-overlay.packages.${system};

    # GMP-free wasm GHC 9.14 for purs-repl-core.wasm (see nix/ghc-wasm-native.nix); not on PATH
    # (it would clash with all_9_14's wasm32-wasi-ghc), repl-core/build.sh finds it via WASM_GHC
    ghc-wasm-native = pkgs.callPackage ./nix/ghc-wasm-native.nix {
      inherit (wasm) wasi-sdk nodejs npm-deps;
    };

    # nixpkgs' micromamba is a wrapper script around mamba-cpp's .mamba-wrapped; the shell
    # hook takes the command name from the real binary's file name and only accepts
    # mamba/micromamba, so `micromamba activate` fails. Ship the binary under its proper name.
    micromamba = pkgs.runCommand "micromamba-${pkgs.mamba-cpp.version}" { } ''
      install -Dm755 ${pkgs.mamba-cpp}/bin/.mamba-wrapped $out/bin/micromamba
    '';

    # FHS, because conda packages (JupyterLite build env) and pixi envs expect a regular
    # Linux filesystem layout.
    fhs = pkgs.buildFHSEnv {
      name = "fpwasm-dev";

      targetPkgs = p: [
        # Haskell: GHC 9.14 wasm backend (same major as purs-wasm), native GHC for host tools
        wasm.all_9_14
        p.ghc
        p.cabal-install

        # PureScript: reference compiler and package manager (package sets, precompiled output)
        ps.purs-0_15_17
        ps.spago
        ps.purs-tidy
        ps.purs-backend-es

        # C/C++ and emscripten (MicroHs browser build, xeus)
        p.gcc
        p.gnumake
        p.cmake
        p.pkg-config
        p.emscripten

        # JupyterLite build env (micromamba) and xeus-haskell's upstream tasks (pixi)
        micromamba
        p.pixi

        # System libs expected by conda packages
        p.zlib
        p.glib
        p.stdenv.cc.cc.lib

        # emscripten-forge style conda packages (our xeus-haskell builds, package channels)
        p.rattler-build

        # JS side: kernels, spikes, headless browser checks
        p.nodejs_24
        p.chromium
        p.esbuild  # `spago bundle` calls it from PATH
        # Playwright (galata UI tests) can't run its downloaded browsers on NixOS
        p.playwright-driver.browsers

        # scripts (serve.py) without the mamba env
        p.python3

        # archives: .conda packages (zip + zstd), registry tarballs, bindists
        p.gnutar
        p.gzip
        p.xz
        p.zstd
        p.unzip
        p.brotli  # transfer size estimates

        p.git
        p.curl
        p.jq
        p.ripgrep
        p.file
        p.hyperfine
        p.wabt  # wasm-objdump etc. to inspect imports/exports
      ];

      profile = ''
        export MAMBA_ROOT_PREFIX=$HOME/.mamba
        export WASM_GHC=${ghc-wasm-native}/bin
        export PLAYWRIGHT_BROWSERS_PATH=${pkgs.playwright-driver.browsers}
        export PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=true
        eval "$(micromamba shell hook --shell=posix)"
      '';
    };
  in
  {
    devShells.${system}.default = fhs.env;
    packages.${system} = {
      fpwasm-dev = fhs;
      inherit ghc-wasm-native;
    };
  };
}
