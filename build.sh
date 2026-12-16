#!/usr/bin/env bash
# Build the extension (TypeScript, labextension bundle, assets). Run in the toolchain shell
# (`nix run .#fpwasm-dev`) with the JupyterLite environment active (environment.yml), or set
# JUPYTERLAB_CORE_PACKAGE to JupyterLab's staging/package.json.
set -euo pipefail
cd "$(dirname "$0")"
export JUPYTERLAB_CORE_PACKAGE=${JUPYTERLAB_CORE_PACKAGE:-$(${PYTHON:-python3} -c \
  'import jupyterlab, os; print(os.path.join(os.path.dirname(jupyterlab.__file__), "staging", "package.json"))')}
npm run build
