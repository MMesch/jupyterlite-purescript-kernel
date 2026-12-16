// Drive purs-repl-core.wasm under node:wasi (same protocol as the browser worker):
//   node repl-node.mjs WASM DIR load FILE...       make the modules (paths relative to DIR)
//   node repl-node.mjs WASM DIR repl FILE...       load, then read REPL inputs from stdin
//                                                  (one per line; blank line = separator)
// DIR is preopened as "."; output goes to DIR/.psci_modules.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { WASI } from 'node:wasi';
import { argv, env, exit, stdin } from 'node:process';

const [wasmPath, dir, mode, ...files] = argv.slice(2);
if (!mode) {
  console.error('usage: node repl-node.mjs WASM DIR load|repl FILE...');
  exit(2);
}

// GHC's RTS chdir()s to $PWD at startup, which fails for a host path that is not preopened
const { PWD, ...guestEnv } = env;
const wasi = new WASI({ version: 'preview1', args: ['purs-repl-core'], env: guestEnv,
  preopens: { '.': dir }, returnOnExit: true });
const t0 = performance.now();
const instance = await WebAssembly.instantiate(
  await WebAssembly.compile(readFileSync(wasmPath)), wasi.getImportObject());
wasi.initialize(instance);
instance.exports.hs_init(0, 0);
mkdirSync(join(dir, 'repl'), { recursive: true });
console.error(`instantiate ${(performance.now() - t0).toFixed(0)} ms`);

export function step(req) {
  writeFileSync(join(dir, 'repl/request.json'), JSON.stringify(req));
  const t = performance.now();
  instance.exports.repl_step();
  const res = JSON.parse(readFileSync(join(dir, 'repl/response.json'), 'utf8'));
  res.ms = Math.round(performance.now() - t);
  return res;
}

const show = (label, r) => {
  console.log(`--- ${label} (${r.ms} ms) ok=${r.ok}`);
  if (r.output) console.log(r.output.trimEnd());
  if (r.errors) console.log(r.errors.trimEnd());
  if (r.js) console.log('js:', Object.keys(r.js).join(', '), r.main ?? '');
};

show('load', step({ cmd: 'load', files }));
if (mode === 'repl') {
  let text = '';
  for await (const chunk of stdin) text += chunk;
  for (const input of text.split(/\n\s*\n/).map(s => s.trim()).filter(Boolean)) {
    show(input.split('\n')[0], step({ cmd: 'input', text: input }));
  }
}
