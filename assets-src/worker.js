// Compiler worker: purs-repl-core.wasm (purs repl's core as a wasm reactor) on
// browser_wasi_shim. One instance lives as long as the worker, so the REPL state and the loaded
// externs stay in memory; the in-memory FS holds the precompiled core set (bundle.json).
//   {id, type: 'init'}                          -> {id, ok, log}
//   {id, type: 'input', text, file?, deps?}     -> {id, ok, output, errors, js, main, deps?}
//   {id, type: 'analyze', text, file?}          -> {id, ok, deps}   (parse only, reactive)
//   {id, type: 'forget', names}                 -> {id, ok}   (drop definitions, reactive)
//   {id, type: 'complete', text}                -> {id, ok, completions: {start, matches}}
//   {id, type: 'module', name, purs, js?, file?} -> {id, ok, errors, js}  (module cell / %load)
//   {id, type: 'install', packages: [name]}     -> {id, ok, log, installed: [name@version]}
//   {id, type: 'load'}                          -> {id, ok, errors, js}   (make after install;
//                                                   js: emitted JS of all installed modules)
//   {id, type: 'rollback'} / {id, type: 'commit'}   undo / store (IndexedDB) the last install
import { WASI, File, Directory, OpenFile, ConsoleStdout, PreopenDirectory } from
  './browser_wasi_shim/index.js';
import { resolve, fetchPackage } from './registry.js';

// The shim's files all have time 0, so purs would take a changed Notebook.purs for unchanged
// (same timestamp as in its cache-db) and keep the old output. User files get a real mtime.
// Its Filestat.write_bytes also puts atim/mtim/ctim at offsets 38/46/52 instead of 40/48/56
// (harmless while they are 0), so this stat writes the WASI layout itself.
class Stat {
  constructor(s, time) {
    Object.assign(this, s);
    this.atim = this.mtim = this.ctim = time;
  }
  write_bytes(view, ptr) {
    view.setBigUint64(ptr, this.dev, true);
    view.setBigUint64(ptr + 8, this.ino, true);
    view.setUint8(ptr + 16, this.filetype);
    view.setBigUint64(ptr + 24, this.nlink, true);
    view.setBigUint64(ptr + 32, this.size, true);
    view.setBigUint64(ptr + 40, this.atim, true);
    view.setBigUint64(ptr + 48, this.mtim, true);
    view.setBigUint64(ptr + 56, this.ctim, true);
  }
}
class TimedFile extends File {
  constructor(data, time) {
    super(data);
    this.time = time;
  }
  stat() {
    return new Stat(super.stat(), this.time);
  }
}

const OUT = '.psci_modules';  // purs repl's output directory
let repl;      // exports of the purs-repl-core instance
const stdout = [];  // what the instance prints (debugging)
let root;      // Map<string, Inode>: the FS root, kept between compiles
let sources;   // .purs paths of all packages, passed to every compile (make needs all sources)
let setVersion;  // package set the core was built from
const have = new Map();    // package name -> version (core and installed)
let batches = [];          // installs: {packages: [name], paths: [.purs], modules: [name]}
// Core modules' interfaces are loaded on demand: at startup what `import Prelude` and the REPL
// need, later the modules an input imports (with their imports). After a make (install) all are.
let progress = null;       // reports progress of the running install/load to the kernel
let coreOrder = [];        // core modules in dependency order
let coreImports = {};      // core module -> modules it imports
const loaded = new Set();  // core modules whose interfaces the REPL core has
let allLoaded = false;

/** Load the interfaces of these core modules and what they import, if not loaded yet. */
function ensure(modules) {
  if (allLoaded) return { ok: true };
  const todo = new Set();
  const visit = m => {
    if (loaded.has(m) || todo.has(m) || !(m in coreImports)) return;
    todo.add(m);
    for (const dep of coreImports[m]) visit(dep);
  };
  for (const m of modules) visit(m);
  if (!todo.size) return { ok: true };
  const r = step({ cmd: 'loadExterns', modules: coreOrder.filter(m => todo.has(m)) });
  if (r.ok) for (const m of todo) loaded.add(m);
  return r;
}

/** CoreFn (corefn.json) of these modules and of all the notebook's cell modules (%model calls). */
function corefn(modules) {
  const out = root.get(OUT)?.contents;
  const cells = [...(out?.keys() ?? [])].filter(m => /^PSCI\.Cell\d+$/.test(m));
  const files = {};
  for (const m of new Set([...modules, ...cells])) {
    const text = readText(`${OUT}/${m}/corefn.json`);
    if (text) files[m] = text;
  }
  return { ok: true, files };
}

/** Completions; after `import` (or `:browse`) also the core modules not loaded yet. */
function complete(text) {
  const r = step({ cmd: 'complete', text });
  const m = text.match(/^\s*(?:import|:browse)\s+([A-Z][\w.]*)?$/);
  if (!m || allLoaded || !r.ok) return r;
  const prefix = m[1] ?? '';
  const known = new Set(r.completions?.matches ?? []);
  const more = coreOrder.filter(mod => mod.startsWith(prefix) && !known.has(mod)).sort();
  const start = text.length - prefix.length;
  return { ...r, completions: { start, matches: [...(r.completions?.matches ?? []), ...more] } };
}

/** The modules a text imports (also `:browse M`). */
const importsOf = text => [...text.matchAll(/^\s*(?:import|:browse)\s+([A-Z][\w]*(?:\.[A-Z][\w]*)*)/gm)].map(m => m[1]);

/** A request, with the core modules its text imports loaded first; an unknown core module is
 *  loaded and the request tried again. */
function withImports(text, request) {
  ensure(importsOf(text));
  let r = request();
  for (let tries = 0; !r.ok && tries < 3; tries++) {
    const missing = [...String(r.errors ?? '').replace(/\u001b\[[0-9;]*m/g, '').matchAll(/Unknown module ([A-Z][\w.]*)/g)]
      .map(m => m[1]).filter(m => m in coreImports && !loaded.has(m));
    if (!missing.length || !ensure(missing).ok) break;
    r = request();
  }
  return r;
}

function lookup(path, create) {
  const parts = path.split('/');
  let dir = root;
  for (const p of parts.slice(0, -1)) {
    let next = dir.get(p);
    if (!next) {
      if (!create) return undefined;
      next = new Directory(new Map());
      dir.set(p, next);
    }
    dir = next.contents;
  }
  return { dir, name: parts.at(-1) };
}
const writeFile = (path, data) => {
  const { dir, name } = lookup(path, true);
  dir.set(name, new File(data));
};
const readText = path => {
  const r = lookup(path, false);
  const f = r?.dir.get(r.name);
  return f?.data ? new TextDecoder().decode(f.data) : undefined;
};

async function init() {
  // where startup time goes (returned with the result)
  const timings = {};
  let t = performance.now();
  const lap = (name) => { const now = performance.now(); timings[name] = Math.round(now - t); t = now; };
  const [wasm, bundle] = await Promise.all([
    WebAssembly.compileStreaming(fetch(new URL('purs-repl-core.wasm', import.meta.url))),
    fetch(new URL('bundle.json', import.meta.url)).then(r => r.json()),
  ]);
  lap('download+compile');
  root = new Map();
  const enc = new TextEncoder();
  const fromBase64 = Uint8Array.fromBase64 ?? (b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0)));
  for (const [path, f] of Object.entries(bundle.files)) {
    writeFile(path, f.text !== undefined ? enc.encode(f.text) : fromBase64(f.b64));
  }
  sources = [...bundle.purs];
  setVersion = bundle.set;
  for (const path of sources) {
    const m = path.match(/^pkgs\/(.+)-(\d+\.\d+\.\d+)\//);
    if (m) have.set(m[1], m[2]);
  }
  writeFile('repl/.keep', new Uint8Array());
  lap('filesystem');
  // "@progress i n Module" lines (make, see Main.hs) go to the request that reports progress
  const out = ConsoleStdout.lineBuffered(line => {
    const m = line.match(/^@progress (\d+) (\d+) (.+)$/);
    if (m) progress?.({ phase: 'compile', done: +m[1], total: +m[2], module: m[3] });
    else stdout.push(line);
  });
  const fds = [new OpenFile(new File([])), out, out, new PreopenDirectory('.', root)];
  const wasi = new WASI(['purs-repl-core'], [], fds);
  const instance = await WebAssembly.instantiate(wasm, { wasi_snapshot_preview1: wasi.wasiImport });
  wasi.initialize(instance);
  repl = instance.exports;
  repl.hs_init(0, 0);
  lap('instantiate');
  // the core set is precompiled: load its externs only (no make over all sources), on demand
  // (what the REPL and `import Prelude` need now); fall back to a full load (e.g. an older
  // bundle without imports)
  coreOrder = bundle.order ?? [];
  coreImports = bundle.imports ?? {};
  let r = bundle.imports ? ensure(['Prelude', 'Effect', 'PSCI.Support']) : { ok: false };
  if (!r.ok) {
    r = step({ cmd: 'load', files: sources });
    allLoaded = r.ok;
  }
  lap('load');
  // what purs repl's default .purs-repl file does
  const p = r.ok ? input('import Prelude') : r;
  lap('import Prelude');
  return { ok: p.ok, log: p.errors ?? r.output, modules: sources.length, packages: have.size, set: setVersion, timings };
}

/** One request to the REPL core (see repl-core/app-repl/Main.hs). */
function step(req) {
  writeFile('repl/request.json', new TextEncoder().encode(JSON.stringify(req)));
  stdout.length = 0;
  repl.repl_step();
  const res = JSON.parse(readText('repl/response.json'));
  if (stdout.length) res.stdout = stdout.join('\n');
  return res;
}

/**
 * A REPL input; `file` (e.g. cells/cell-3.purs) names it in errors and source maps; `deps`
 * asks for the dependency analysis (reactive notebooks).
 */
function input(text, file, deps) {
  if (file) {
    const { dir, name } = lookup(file, true);
    dir.set(name, new File(new TextEncoder().encode(text)));
  }
  return withSourceMaps(step({ cmd: 'input', text, file: file ?? null, deps: !!deps }));
}

const base64 = (text) => {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};
const normalize = (path) => path.split('/').reduce((acc, part) => {
  if (part === '..') acc.pop(); else if (part && part !== '.') acc.push(part);
  return acc;
}, []).join('/');

/**
 * Make emitted JS debuggable outside this FS: the source map gets readable source names and
 * the PureScript sources themselves (sourcesContent), and is inlined as a data URL; scripts get
 * a stable name (purescript/<Module>.js) instead of a blob: URL in devtools and stack traces.
 */
function withSourceMaps(res) {
  if (!res.js) return res;
  for (const [mod, files] of Object.entries(res.js)) {
    if (files['index.js.map'] && files['index.js']) {
      const map = JSON.parse(files['index.js.map']);
      map.sources = (map.sources ?? []).map(src => normalize(`${OUT}/${mod}/${src}`));
      map.sourcesContent = map.sources.map(src => readText(src) ?? null);
      files['index.js.map'] = JSON.stringify(map);
      files['index.js'] = files['index.js'].replace(/\/\/# sourceMappingURL=\S*\s*$/, '') +
        `//# sourceURL=purescript/${mod}.js\n//# sourceMappingURL=data:application/json;base64,${base64(files['index.js.map'])}\n`;
    }
    if (files['foreign.js']) files['foreign.js'] += `\n//# sourceURL=purescript/${mod}.foreign.js\n`;
  }
  return res;
}

/**
 * A module (a module cell or a file loaded with %load): its source and optionally its foreign JS;
 * `file` names it in errors and source maps (default user/<Module>.purs).
 */
function compileModule(name, purs, js, file = `user/${name}.purs`) {
  const jsFile = file.replace(/\.purs$/, '.js');
  const now = BigInt(Date.now()) * 1_000_000n;
  const write = (path, text) => {
    const { dir, name: base } = lookup(path, true);
    dir.set(base, new TimedFile(new TextEncoder().encode(text), now));
  };
  write(file, purs);
  if (js !== undefined) write(jsFile, js);
  return withSourceMaps(step({ cmd: 'module', file, foreign: js !== undefined ? jsFile : null }));
}

/** Make with the installed packages; returns the emitted JS of all installed modules. */
function load() {
  const r = step({ cmd: 'load', files: sources });
  if (!r.ok) return r;
  allLoaded = true;  // make loaded every module
  const js = {};
  for (const mod of batches.flatMap(b => b.modules)) {
    js[mod] = {
      'index.js': readText(`${OUT}/${mod}/index.js`),
      'index.js.map': readText(`${OUT}/${mod}/index.js.map`),
      'foreign.js': readText(`${OUT}/${mod}/foreign.js`),
    };
  }
  return withSourceMaps({ ...r, js });
}

// Installed packages are kept in IndexedDB (sources, compiled output, cache-db entries), keyed
// by compiler and package version, so installing again in a later session needs no compile.
const DB_KEY = (name, version) => `purs-0.15.17-sha512/${name}@${version}`;
let dbPromise;
function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('lite-fp-purescript', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('packages');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}
async function idb(mode, f) {
  const store = (await db()).transaction('packages', mode).objectStore('packages');
  return new Promise((resolve, reject) => {
    const req = f(store);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
const loadPackage = (name, version) =>
  idb('readonly', st => st.get(DB_KEY(name, version))).catch(() => undefined);
const savePackage = (pkg) => idb('readwrite', st => st.put(pkg, DB_KEY(pkg.name, pkg.version)));

function listDir(path) {
  const r = lookup(`${path}/x`, false);
  return r ? [...r.dir.entries()] : [];
}
function readCacheDb() {
  return JSON.parse(readText(`${OUT}/cache-db.json`) ?? '{}');
}

async function install(names) {
  const todo = await resolve(setVersion, names, have);
  const log = [];
  for (const name of names) {
    if (have.has(name)) log.push(`${name}@${have.get(name)} is already installed`);
  }
  // {name, version, sources: {path: bytes}, modules: [name], outputs?: {path: bytes}, cache?: {}}
  let done = 0, bytes = 0;
  const fetched = () => progress?.({ phase: 'fetch', done, total: todo.size, bytes });
  if (todo.size) fetched();
  const pkgs = await Promise.all([...todo].map(async ([name, version]) => {
    const stored = await loadPackage(name, version);
    if (stored) {
      done++;
      fetched();
      return { ...stored, restored: true };
    }
    const { files, size } = await fetchPackage(name, version);
    done++;
    bytes += size;
    fetched();
    const sources = {};
    for (const [path, data] of Object.entries(files)) {
      // tarballs unpack to <name>-<version>/; only src/ is compiled
      if (/^[^/]+\/src\/.*\.(purs|js)$/.test(path)) sources[`pkgs/${path}`] = data;
    }
    const modules = Object.entries(sources).filter(([p]) => p.endsWith('.purs'))
      .map(([, data]) => new TextDecoder().decode(data).match(/^module\s+([\w.]+)/m)?.[1])
      .filter(Boolean);
    return { name, version, sources, modules, size };
  }));

  const batch = { packages: [], paths: [], modules: [], pkgs };
  let cache;
  for (const pkg of pkgs) {
    for (const [path, data] of Object.entries(pkg.sources)) {
      writeFile(path, data);
      if (path.endsWith('.purs')) batch.paths.push(path);
    }
    if (pkg.restored) {
      for (const [path, data] of Object.entries(pkg.outputs)) writeFile(path, data);
      cache ??= readCacheDb();
      Object.assign(cache, pkg.cache);
    }
    batch.modules.push(...pkg.modules);
    batch.packages.push(pkg.name);
    have.set(pkg.name, pkg.version);
  }
  if (cache) writeFile(`${OUT}/cache-db.json`, new TextEncoder().encode(JSON.stringify(cache)));
  sources.push(...batch.paths);
  batches.push(batch);

  const restored = pkgs.filter(p => p.restored);
  const downloaded = pkgs.filter(p => !p.restored);
  if (downloaded.length) {
    const kib = downloaded.reduce((n, p) => n + p.size, 0) / 1024;
    log.push(`fetched ${downloaded.length} package(s) from the registry, ${kib.toFixed(0)} KiB`);
  }
  if (restored.length) log.push(`restored ${restored.length} package(s) from browser storage`);
  return { ok: true, installed: pkgs.map(p => `${p.name}@${p.version}`), log: log.join('\n') };
}

/** After the install compiled: store newly fetched packages with their compiled output. */
async function commit() {
  const batch = batches.at(-1);
  if (!batch) return { ok: true };
  const cache = readCacheDb();
  for (const pkg of batch.pkgs.filter(p => !p.restored)) {
    const outputs = {};
    for (const mod of pkg.modules) {
      for (const [file, inode] of listDir(`${OUT}/${mod}`)) {
        if (inode.data) outputs[`${OUT}/${mod}/${file}`] = inode.data;
      }
    }
    const pkgCache = Object.fromEntries(pkg.modules.filter(m => cache[m]).map(m => [m, cache[m]]));
    const { name, version, sources, modules } = pkg;
    await savePackage({ name, version, sources, modules, outputs, cache: pkgCache })
      .catch(e => console.warn(`could not store ${name}@${version}:`, e));
  }
  return { ok: true };
}

function rollback() {
  const batch = batches.pop();
  if (batch) {
    sources = sources.filter(p => !batch.paths.includes(p));
    for (const name of batch.packages) have.delete(name);
  }
  return { ok: true };
}

onmessage = async ({ data }) => {
  const t0 = performance.now();
  progress = data.type === 'install' || data.type === 'load'
    ? msg => postMessage({ id: data.id, progress: msg })
    : null;
  try {
    const result = data.type === 'init' ? await init()
      : data.type === 'install' ? await install(data.packages)
      : data.type === 'rollback' ? rollback()
      : data.type === 'commit' ? await commit()
      : data.type === 'load' ? load()
      : data.type === 'module' ? withImports(data.purs, () => compileModule(data.name, data.purs, data.js, data.file))
      : data.type === 'input' ? withImports(data.text, () => input(data.text, data.file, data.deps))
      : data.type === 'analyze' ? step({ cmd: 'analyze', text: data.text, file: data.file ?? null })
      : data.type === 'forget' ? step({ cmd: 'forget', names: data.names })
      : data.type === 'complete' ? complete(data.text)
      : data.type === 'model' ? step({ cmd: 'model', modules: data.modules ?? [] })
      : data.type === 'corefn' ? corefn(data.modules ?? [])
      : { ok: false, log: `unknown request ${data.type}` };
    postMessage({ id: data.id, ...result, ms: performance.now() - t0 });
  } catch (e) {
    // install errors (unknown package, network, hash) are for the user: no stack trace
    const log = data.type === 'install' && e instanceof Error ? e.message : String(e?.stack ?? e);
    postMessage({ id: data.id, ok: false, log, ms: performance.now() - t0 });
  }
};
