// The library for web pages without Jupyter (src/lib.ts): bundles it into dist-web/purescript.js
// and copies the compiler and core set (the extension's static/purs, from build-assets.mjs) next
// to it as dist-web/purs/. A page then needs only these two:
//
//   import { createSession } from './purescript.js';
//   const ps = await createSession({ assetsUrl: new URL('./purs/', import.meta.url) });
//
//   node build-web.mjs        (after ./build.sh; esbuild from node_modules, or on PATH)
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const assets = join(here, 'jupyterlite_purescript_kernel/labextension/static/purs');
const out = join(here, 'dist-web');
if (!existsSync(join(assets, 'worker.js'))) throw new Error(`no assets in ${assets}: run ./build.sh first`);

rmSync(out, { recursive: true, force: true });
const esbuild = existsSync(join(here, 'node_modules/.bin/esbuild')) ? join(here, 'node_modules/.bin/esbuild') : 'esbuild';
execFileSync(esbuild, [
  join(here, 'src/lib.ts'), '--bundle', '--format=esm', '--target=es2022', '--minify', '--sourcemap',
  `--outfile=${join(out, 'purescript.js')}`
], { stdio: 'inherit' });
cpSync(assets, join(out, 'purs'), { recursive: true });
console.log(`library in ${out}: purescript.js, purs/`);
