// A stateful property test of the REPL core (repl-core/app-repl/Main.hs): random sequences of cells
// (definitions, redefinitions, names that shadow Prelude's, functions, binds, cells that do not
// compile, expressions) run through purs-repl-core.wasm under node, and every outcome is compared
// with a small model of what the cells mean:
//   - a definition gets the value of its expression when its cell runs (evaluated once);
//   - a function keeps the values it was defined with, as in ghci (later redefinitions of the
//     names it uses do not change it);
//   - \`x <- pure e\`: e sees the old x;
//   - a definition that refers to itself, an unknown name or a type error is a compile error, and
//     a cell that does not compile changes nothing.
// The emitted JavaScript is linked like the kernel's runtime does (src/runtime.ts): a module whose
// text did not change keeps its instance. Needs repl-core/build/purs-repl-core.wasm and assets/
// (the core set, from build.sh); skipped without them.
//   PROPERTY_RUNS=200 node --test test/repl.property.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WASI } from 'node:wasi';

const here = new URL('..', import.meta.url).pathname;
const wasmPath = join(here, 'repl-core/build/purs-repl-core.wasm');
const assets = join(here, 'assets');
const ready = existsSync(wasmPath) && existsSync(join(assets, 'bundle.json'));
const runs = Number(process.env.PROPERTY_RUNS ?? 30);

// --- the REPL core under node, and a linker like the kernel's runtime ------------------------------

let compiled, bundle, dir;
function setUp() {
  compiled ??= new WebAssembly.Module(readFileSync(wasmPath));
  bundle ??= JSON.parse(readFileSync(join(assets, 'bundle.json'), 'utf8'));
  if (!dir) {
    dir = mkdtempSync(join(tmpdir(), 'repl-property-'));
    cpSync(join(assets, '.psci_modules'), join(dir, '.psci_modules'), { recursive: true });
    mkdirSync(join(dir, 'repl'), { recursive: true });
  }
}

/** The core modules `import Prelude` needs, in dependency order (what the worker loads first). */
function preludeClosure() {
  const need = new Set();
  const visit = m => {
    if (need.has(m) || !(m in bundle.imports)) return;
    need.add(m);
    bundle.imports[m].forEach(visit);
  };
  ['Prelude', 'Effect', 'PSCI.Support'].forEach(visit);
  return bundle.order.filter(m => need.has(m));
}

let session = 0;
async function newSession() {
  const { PWD, ...env } = process.env;
  const wasi = new WASI({ version: 'preview1', args: ['repl'], env, preopens: { '.': dir }, returnOnExit: true });
  const instance = await WebAssembly.instantiate(compiled, wasi.getImportObject());
  wasi.initialize(instance);
  instance.exports.hs_init(0, 0);
  const step = req => {
    writeFileSync(join(dir, 'repl/request.json'), JSON.stringify(req));
    instance.exports.repl_step();
    return JSON.parse(readFileSync(join(dir, 'repl/response.json'), 'utf8'));
  };
  assert.ok(step({ cmd: 'loadExterns', modules: preludeClosure() }).ok);
  assert.ok(step({ cmd: 'input', text: 'import Prelude', file: 'c.purs' }).ok);
  const id = ++session;
  const modules = {};  // emitted JS of the session's modules
  const linked = new Map();  // module -> { text, url }
  const bound = new Map();
  globalThis.__purescriptKernel = { bound: (cell, name) => bound.get(`${cell}.${name}`) };
  const dataUrl = text => `data:text/javascript;base64,${Buffer.from(`${text}\n// session ${id}\n`).toString('base64')}`;
  const link = mod => {
    const files = modules[mod];
    if (!files) return pathToFileURL(join(dir, '.psci_modules', mod, 'index.js')).href;
    const text = files['index.js'] + (files['foreign.js'] ?? '');
    if (linked.get(mod)?.text === text) return linked.get(mod).url;
    const foreign = files['foreign.js'] !== undefined ? dataUrl(files['foreign.js']) : undefined;
    const js = files['index.js'].replace(/from "(\.\.?\/[^"]+)"/g, (_, spec) =>
      spec === './foreign.js' ? `from "${foreign}"` : `from "${link(spec.match(/^\.\.\/([^/]+)\/index\.js$/)[1])}"`);
    const url = dataUrl(js);
    linked.set(mod, { text, url });
    return url;
  };
  /** Run a cell; resolves with { ok, value } (value: of an expression). */
  return async text => {
    const r = step({ cmd: 'input', text, file: 'c.purs' });
    if (!r.ok) return { ok: false };
    Object.assign(modules, r.js ?? {});
    for (const s of r.steps ?? []) {
      if (s.cell) {
        await import(link(s.cell));
      } else {
        const action = await import(link(s.bind.action));
        bound.set(`${s.bind.cell}.${s.bind.name}`, action.it());
        await import(link(s.bind.cell));
      }
    }
    return r.main ? { ok: true, value: (await import(link('$PSCI'))).it } : { ok: true };
  };
}

// --- cells and the model ------------------------------------------------------------------------------

const values = ['a', 'b', 'c', 'max', 'identity'];  // max and identity shadow Prelude's functions
const functions = ['f', 'g'];

const expr = fc.letrec(tie => ({
  e: fc.oneof({ depthSize: 'small', withCrossShrink: true },
    fc.record({ lit: fc.integer({ min: 0, max: 20 }) }),
    fc.record({ ref: fc.constantFrom(...values) }),
    fc.record({ call: fc.constantFrom(...functions), arg: tie('e') }),
    fc.record({ add: fc.tuple(tie('e'), tie('e')) })),
})).e;
const body = fc.oneof(expr, fc.record({ add: fc.tuple(expr, fc.constant({ param: true })) }));

const cell = fc.oneof(
  fc.record({ kind: fc.constant('def'), name: fc.constantFrom(...values), e: expr }),
  // no recursive functions: the model does not evaluate recursion
  fc.record({ kind: fc.constant('fn'), name: fc.constantFrom(...functions), e: body }).filter(c => !mentions(c.e, c.name)),
  fc.record({ kind: fc.constant('bind'), name: fc.constantFrom(...values), e: expr }),
  fc.record({ kind: fc.constant('bad'), name: fc.constantFrom(...values) }),
  fc.record({ kind: fc.constant('check'), e: expr }));

const show = e =>
  'lit' in e ? String(e.lit) : 'ref' in e ? e.ref : 'param' in e ? 'y'
  : 'call' in e ? `(${e.call} (${show(e.arg)}))` : `(${show(e.add[0])} + ${show(e.add[1])})`;

// everything is an Int (also because of type classes like Semiring for functions, `max + y` would
// otherwise be a valid sum of functions)
const source = c =>
  c.kind === 'def' ? `${c.name} :: Int\n${c.name} = ${show(c.e)}`
  : c.kind === 'fn' ? `${c.name} :: Int -> Int\n${c.name} y = ${show(c.e)}`
  : c.kind === 'bind' ? `${c.name} <- pure (${show(c.e)} :: Int)`
  : c.kind === 'bad' ? `${c.name} = "oops" + 1`
  : `(${show(c.e)} :: Int)`;

const mentions = (e, name) =>
  'ref' in e ? e.ref === name : 'call' in e ? e.call === name || mentions(e.arg, name)
  : 'add' in e ? mentions(e.add[0], name) || mentions(e.add[1], name) : false;

/** The value of an expression in the model, or undefined if it does not compile. */
function evaluate(e, env, y) {
  if ('lit' in e) return e.lit;
  if ('param' in e) return y;
  if ('ref' in e) return typeof env[e.ref] === 'number' ? env[e.ref] : undefined;
  if ('call' in e) {
    const f = env[e.call];
    const arg = evaluate(e.arg, env, y);
    return typeof f === 'function' && arg !== undefined ? f(arg) : undefined;
  }
  const [l, r] = e.add.map(x => evaluate(x, env, y));
  return l === undefined || r === undefined ? undefined : l + r;
}

/** What a cell does in the model: { ok, value?, env } (the new environment). */
function model(c, env) {
  const fail = { ok: false, env };
  switch (c.kind) {
    case 'def': {
      if (mentions(c.e, c.name)) return fail;  // a definition that refers to itself
      const v = evaluate(c.e, env);
      return v === undefined ? fail : { ok: true, env: { ...env, [c.name]: v } };
    }
    case 'fn': {
      // compiles if all names it uses exist (with a parameter: a number) ...
      if (evaluate(c.e, env, 0) === undefined) return fail;
      const captured = { ...env };  // ... and keeps their values
      return { ok: true, env: { ...env, [c.name]: y => evaluate(c.e, captured, y) } };
    }
    case 'bind': {
      const v = evaluate(c.e, env);  // the action sees the old value of the name
      return v === undefined ? fail : { ok: true, env: { ...env, [c.name]: v } };
    }
    case 'bad':
      return fail;
    case 'check': {
      const v = evaluate(c.e, env);
      return v === undefined ? fail : { ok: true, value: v, env };
    }
  }
}

test('the REPL core agrees with the model on random cell sequences', { skip: !ready && 'needs the built REPL core and assets' }, async () => {
  setUp();
  // fns in a model value: compare by calling (the same arguments the final check uses)
  await fc.assert(fc.asyncProperty(fc.array(cell, { minLength: 1, maxLength: 14 }), async cells => {
    const run = await newSession();
    let env = {};
    for (const c of cells) {
      const expected = model(c, env);
      const got = await run(source(c));
      assert.equal(got.ok, expected.ok, `"${source(c)}" should ${expected.ok ? '' : 'not '}compile`);
      if (expected.value !== undefined) assert.equal(got.value, expected.value, `value of ${source(c)}`);
      env = expected.env;
    }
    // every defined name has its model value now
    for (const [name, v] of Object.entries(env)) {
      if (typeof v === 'number') assert.equal((await run(name)).value, v, `${name} at the end`);
      else assert.equal((await run(`${name} 2`)).value, v(2), `${name} 2 at the end`);
    }
  }), { numRuns: runs });
});
