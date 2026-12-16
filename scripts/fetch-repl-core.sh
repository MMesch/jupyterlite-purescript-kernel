#!/usr/bin/env bash
# Download the prebuilt purs-repl-core.wasm (and its licence file) from the GitHub release named
# in repl-core/RELEASE into repl-core/build/, and check it against
# repl-core/purs-repl-core.wasm.sha256. For CI, which does not build the wasm (repl-core/build.sh
# needs the GMP-free wasm GHC). Needs gh, authenticated (GH_TOKEN in CI).
set -euo pipefail
cd "$(dirname "$0")/.."
release=$(cat repl-core/RELEASE)
mkdir -p repl-core/build
gh release download "$release" --pattern purs-repl-core.wasm --dir repl-core/build --clobber
(cd repl-core/build && sha256sum -c ../purs-repl-core.wasm.sha256)
