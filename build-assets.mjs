// Kernel assets: precompile the core package set and put compiler + core into the built
// extension's static folder (jupyterlite_purescript_kernel/labextension/static/purs/), next to worker.js.
//   node build-assets.mjs           (after `jupyter-builder build`, which empties static/)
// The compiled core set is cached in assets/ (delete it to rebuild).
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import { fetchPackage, resolve } from './assets-src/registry.js';

const here = new URL('.', import.meta.url).pathname;
const assets = join(here, 'assets');
const target = join(here, 'jupyterlite_purescript_kernel/labextension/static/purs');

const PACKAGE_SET = '87.0.0';
const PACKAGES = [
  'prelude', 'console', 'effect', 'psci-support', 'arrays', 'ordered-collections', 'strings',
  'lists', 'maybe', 'either', 'tuples', 'transformers', 'foldable-traversable', 'integers',
  'numbers', 'refs', 'random', 'web-html', 'aff',
  // typical in notebooks: debugging, records and objects, JSON, HTTP, drawing, time
  'debug', 'record', 'foreign-object', 'argonaut-core', 'argonaut-codecs', 'fetch', 'js-promise-aff',
  'canvas', 'now', 'js-timers',
];
// the kernel's own modules (Kernel.Output), compiled with the core set
const KERNEL_LIB = join(here, 'kernel-lib');
// purs 0.15.17 REPL core, built with a GMP-free GHC (repl-core/build.sh)
const PURS_WASM = join(here, 'repl-core/build/purs-repl-core.wasm');
const OUT = '.psci_modules';  // purs repl's output directory

const walk = dir => readdirSync(dir).flatMap(f => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? walk(p) : [p];
});

if (!existsSync(join(assets, 'bundle.json'))) {
  rmSync(assets, { recursive: true, force: true });
  // the same registry code the kernel uses in the browser (package set, SHA-256 check, untar)
  const todo = await resolve(PACKAGE_SET, PACKAGES, new Map());
  for (const [name, version] of todo) {
    const { files } = await fetchPackage(name, version);
    for (const [path, data] of Object.entries(files)) {
      mkdirSync(join(assets, 'pkgs', dirname(path)), { recursive: true });
      writeFileSync(join(assets, 'pkgs', path), data);
    }
  }
  console.error(`fetched ${todo.size} packages from package set ${PACKAGE_SET}`);
  cpSync(join(KERNEL_LIB, 'src'), join(assets, 'kernel/src'), { recursive: true });
  const sources = [...walk(join(assets, 'pkgs')), ...walk(join(assets, 'kernel'))]
    .filter(p => p.includes('/src/') && /\.(purs|js)$/.test(p));
  const purs = sources.filter(p => p.endsWith('.purs')).map(p => relative(assets, p)).sort();
  const t0 = Date.now();
  // the REPL core's 'load' is a full make; externs must come from the same compiler version
  const log = execFileSync('node', [join(here, 'repl-core/repl-node.mjs'), PURS_WASM, assets, 'load',
    ...purs], { stdio: ['ignore', 'pipe', 'inherit'] }).toString();
  if (!/ok=true/.test(log)) throw new Error(`core set does not compile:\n${log}`);
  // make's dependency order of the modules, for the kernel's fast startup (loadExterns)
  const order = JSON.parse(readFileSync(join(assets, 'repl/response.json'), 'utf8')).modules;
  if (!order?.length) throw new Error('no module order from load');
  console.error(`compiled ${purs.length} modules in ${((Date.now() - t0) / 1000).toFixed(1)} s`);

  // The browser FS (browser_wasi_shim) reports mtime 0 for every file. With the build machine's
  // timestamps in cache-db.json, purs would fall back to hashing all core sources (SHA-512 in
  // wasm) at every kernel start; with 0 it sees them as unchanged right away.
  const cacheDb = join(assets, OUT, 'cache-db.json');
  const db = JSON.parse(readFileSync(cacheDb, 'utf8'));
  for (const files of Object.values(db)) {
    for (const entry of Object.values(files)) entry[0] = '1970-01-01T00:00:00Z';
  }
  writeFileSync(cacheDb, JSON.stringify(db));

  // the worker's FS: sources (make needs them) and output; externs.cbor as base64
  const files = {};
  for (const p of [...sources, ...walk(join(assets, OUT))]) {
    const rel = relative(assets, p);
    files[rel] = rel.endsWith('.cbor')
      ? { b64: readFileSync(p).toString('base64') }
      : { text: readFileSync(p, 'utf8') };
  }
  // each module's imports, so the kernel can load a module's interface with its dependencies
  // when it is first imported
  const imports = {};
  for (const p of purs) {
    const text = readFileSync(join(assets, p), 'utf8');
    const name = text.match(/^module\s+([A-Z][\w.]*)/m)?.[1];
    if (!name) continue;
    imports[name] = [...text.matchAll(/^import\s+([A-Z][\w]*(?:\.[A-Z][\w]*)*)/gm)]
      .map(m => m[1]).filter(m => m !== 'Prim' && !m.startsWith('Prim.'));
  }
  writeFileSync(join(assets, 'bundle.json'), JSON.stringify({ set: PACKAGE_SET, purs, order, imports, files }));
}

rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
for (const f of ['worker.js', 'registry.js']) cpSync(join(here, 'assets-src', f), join(target, f));
cpSync(join(here, 'node_modules/@bjorn3/browser_wasi_shim/dist'), join(target, 'browser_wasi_shim'),
  { recursive: true, filter: src => !src.endsWith('.tsbuildinfo') });
cpSync(PURS_WASM, join(target, 'purs-repl-core.wasm'));
cpSync(join(assets, 'bundle.json'), join(target, 'bundle.json'));
// the output iframes import core modules from here
// without purs's output/package.json ({"type":"module"}, for node): tools that read JupyterLab
// extensions from wheels (e.g. notebook.link) take every package.json under an extension for its
// manifest
cpSync(join(assets, OUT), join(target, 'output'), {
  recursive: true,
  filter: src => src !== join(assets, OUT, 'package.json'),
});
// the core modules' source maps point at ../../pkgs/<package>/src/...: serve the sources there,
// so devtools show PureScript also when stepping into library code
cpSync(join(assets, 'pkgs'), join(target, 'pkgs'), {
  recursive: true,
  filter: src => statSync(src).isDirectory() || /\/src\/.*\.(purs|js)$/.test(src),
});
cpSync(join(assets, 'kernel'), join(target, 'kernel'), { recursive: true });

// Third-party notices for what is shipped in static/purs: the compiler wasm (its licences are
// collected by repl-core/licenses.mjs when it is built), the PureScript packages of the core set
// (sources and compiled JS), browser_wasi_shim, and the PureScript logo (the kernel icon, in the
// extension's JS bundle, whose npm dependencies are in its own third-party-licenses.json from
// @jupyter/builder).
const hr = '='.repeat(78);
const notice = [`Third-party licences of the PureScript kernel's assets (static/purs).

1. purs-repl-core.wasm: the PureScript compiler's REPL core, see section 1.
2. PureScript packages of package set ${PACKAGE_SET}, shipped as sources and compiled JS
   (bundle.json, output/), see section 2.
3. browser_wasi_shim (worker's WASI implementation), see section 3.
4. The PureScript logo (the kernel's icon), see section 4.
`];
notice.push(`\n${hr}\n1. purs-repl-core.wasm\n${hr}\n\n` + readFileSync(join(here, 'repl-core/purs-repl-core.licenses.txt'), 'utf8'));
notice.push(`\n${hr}\n2. PureScript packages\n${hr}\n`);
for (const pkg of readdirSync(join(assets, 'pkgs')).sort()) {
  const dir = join(assets, 'pkgs', pkg);
  const license = existsSync(join(dir, 'purs.json')) ? JSON.parse(readFileSync(join(dir, 'purs.json'), 'utf8')).license : '?';
  const files = readdirSync(dir).filter(f => /^(LICEN[CS]E|COPYING)/i.test(f));
  if (!files.length) throw new Error(`no licence file in ${pkg}`);
  notice.push(`\n--- ${pkg} (${license}) ---\n\n` + files.map(f => readFileSync(join(dir, f), 'utf8').trimEnd()).join('\n\n') + '\n');
}
const shim = join(here, 'node_modules/@bjorn3/browser_wasi_shim');
const shimVersion = JSON.parse(readFileSync(join(shim, 'package.json'), 'utf8')).version;
notice.push(`\n${hr}\n3. @bjorn3/browser_wasi_shim ${shimVersion} (MIT OR Apache-2.0)\n${hr}\n\n` +
  readdirSync(shim).filter(f => /^LICEN[CS]E/i.test(f)).map(f => `--- ${f} ---\n` + readFileSync(join(shim, f), 'utf8').trimEnd()).join('\n\n') + '\n');
notice.push(`\n${hr}\n4. PureScript logo (CC BY 4.0)\n${hr}\n\nThe kernel's icon is the PureScript logo by Gareth Hughes (2014), from
https://github.com/purescript/logo, licensed under the Creative Commons Attribution 4.0
International license (CC BY 4.0, https://creativecommons.org/licenses/by/4.0/). Changes: cropped
to the symbol on the dark background; the drawing itself is unchanged. It is part of the
extension's JavaScript (src/logo.ts in the source repository).\n`);
writeFileSync(join(target, 'THIRD-PARTY-LICENSES.txt'), notice.join(''));

console.error(`assets -> ${relative(here, target)}`);
