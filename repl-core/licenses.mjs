// Licence texts of everything linked into build/purs-repl-core.wasm, for the third-party
// notices: the Haskell packages in cabal's plan (closure of exe:purs-repl-core, GHC's boot
// libraries included), wasi-libc and LLVM's compiler-rt builtins.
//   node licenses.mjs     (after build.sh)  -> purs-repl-core.licenses.txt
// Downloads go to build/licenses-cache/.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const here = new URL('.', import.meta.url).pathname;
const build = join(here, 'build');
const cache = join(build, 'licenses-cache');
mkdirSync(cache, { recursive: true });

async function download(url, file) {
  const path = join(cache, file);
  if (!existsSync(path)) {
    const res = await fetch(url);
    if (!res.ok) return undefined;
    writeFileSync(path, Buffer.from(await res.arrayBuffer()));
  }
  return path;
}

// --- Haskell packages ------------------------------------------------------------------------
const plan = JSON.parse(readFileSync(join(build, 'dist-newstyle/cache/plan.json'), 'utf8'));
const units = new Map(plan['install-plan'].map(u => [u.id, u]));
const exe = plan['install-plan'].find(u => u['pkg-name'] === 'purescript' && u['component-name'] === 'exe:purs-repl-core');
// library dependencies only: exe-depends (build tools such as happy) are not linked
const deps = u => [...(u.depends ?? []), ...Object.values(u.components ?? {}).flatMap(c => c.depends ?? [])];
const seen = new Set();
const queue = [exe.id];
while (queue.length) {
  const id = queue.shift();
  if (seen.has(id)) continue;
  seen.add(id);
  queue.push(...deps(units.get(id) ?? {}));
}
const packages = new Map();  // "name-version" -> unit
for (const id of seen) {
  const u = units.get(id);
  if (u) packages.set(`${u['pkg-name']}-${u['pkg-version']}`, u);
}

/** License files of an unpacked package directory, per its .cabal file. */
function licenseTexts(dir) {
  const cabal = readdirSync(dir).find(f => f.endsWith('.cabal'));
  const text = cabal ? readFileSync(join(dir, cabal), 'utf8') : '';
  const license = text.match(/^license\s*:\s*(.+)$/im)?.[1].trim() ?? '?';
  let files = [...text.matchAll(/^license-files?\s*:\s*(.+(?:\n[ \t]+\S.*)*)/gim)]
    .flatMap(m => m[1].split(/[\s,]+/)).filter(Boolean);
  if (!files.length) files = readdirSync(dir).filter(f => /^(LICEN[CS]E|COPYING)/i.test(f));
  return { license, texts: files.filter(f => existsSync(join(dir, f))).map(f => readFileSync(join(dir, f), 'utf8')) };
}

const store = join(homedir(), '.ghc-wasm/.cabal/packages/hackage.haskell.org');
const sections = [];
const missing = [];
for (const [nv, u] of [...packages].sort()) {
  const name = u['pkg-name'];
  const version = u['pkg-version'];
  let dir;
  if (u.style === 'local') {
    dir = join(build, name);
  } else {
    let tarball = join(store, name, version, `${nv}.tar.gz`);
    if (!existsSync(tarball)) {
      tarball = await download(`https://hackage.haskell.org/package/${nv}/${nv}.tar.gz`, `${nv}.tar.gz`);
    }
    if (tarball) {
      dir = join(cache, nv);
      if (!existsSync(dir)) execFileSync('tar', ['xzf', tarball, '-C', cache]);
    }
  }
  const found = dir && existsSync(dir) ? licenseTexts(dir) : undefined;
  if (!found?.texts.length) {
    missing.push(nv);
    continue;
  }
  sections.push({ title: `${nv} (Haskell package, ${found.license})`, texts: found.texts });
}

// rts, ghc-internal, ghc-prim, ...: GHC's own licence
if (missing.length) {
  const ghcLicense = await download('https://gitlab.haskell.org/ghc/ghc/-/raw/ghc-9.14/LICENSE', 'ghc-LICENSE');
  if (!ghcLicense) throw new Error(`no licence found for ${missing.join(', ')}`);
  sections.push({
    title: `${missing.join(', ')} (parts of GHC, BSD-3-Clause: The Glasgow Haskell Compiler License)`,
    texts: [readFileSync(ghcLicense, 'utf8')],
  });
}

// --- wasi-libc and compiler-rt (versions from the wasi-sdk the wasm GHC links with) -----------
const clang = execFileSync('readlink', ['-f', execFileSync('which', ['wasm32-wasi-clang']).toString().trim()]).toString().trim();
const sdkVersion = readFileSync(join(clang, '../../VERSION'), 'utf8');
const libcShort = sdkVersion.match(/^wasi-libc: (\w+)/m)[1];
const llvmVersion = sdkVersion.match(/^llvm-version: ([\d.]+)/m)[1];
const commit = (await (await fetch(`https://api.github.com/repos/WebAssembly/wasi-libc/commits/${libcShort}`)).json()).sha;
if (!commit) throw new Error(`wasi-libc commit ${libcShort} not found`);
const libcFiles = ['LICENSE', 'LICENSE-MIT', 'LICENSE-APACHE', 'LICENSE-APACHE-LLVM',
  'libc-top-half/musl/COPYRIGHT', 'libc-bottom-half/cloudlibc/LICENSE', 'fts/musl-fts/COPYING'];
const libcTexts = [];
for (const f of libcFiles) {
  const p = await download(`https://raw.githubusercontent.com/WebAssembly/wasi-libc/${commit}/${f}`, `wasi-libc-${f.replaceAll('/', '_')}`);
  if (!p) throw new Error(`wasi-libc ${f} not found`);
  libcTexts.push(`--- ${f} ---\n` + readFileSync(p, 'utf8'));
}
// emmalloc's MIT notice is in its source file
const emmalloc = await download(`https://raw.githubusercontent.com/WebAssembly/wasi-libc/${commit}/emmalloc/emmalloc.c`, 'wasi-libc-emmalloc.c');
if (emmalloc) {
  const head = readFileSync(emmalloc, 'utf8').match(/^\/\*[\s\S]*?\*\//)?.[0];
  if (head) libcTexts.push('--- emmalloc/emmalloc.c (notice) ---\n' + head + '\n');
}
sections.push({ title: `wasi-libc ${commit.slice(0, 12)} (wasi-sdk ${sdkVersion.split('\n')[0]})`, texts: libcTexts });
const rt = await download(`https://raw.githubusercontent.com/llvm/llvm-project/llvmorg-${llvmVersion}/compiler-rt/LICENSE.TXT`, `compiler-rt-${llvmVersion}-LICENSE.TXT`);
if (!rt) throw new Error('compiler-rt licence not found');
sections.push({ title: `LLVM compiler-rt builtins ${llvmVersion} (Apache-2.0 WITH LLVM-exception)`, texts: [readFileSync(rt, 'utf8')] });

// --- write ------------------------------------------------------------------------------------
const wasm = readFileSync(join(build, 'purs-repl-core.wasm'));
const sha = createHash('sha256').update(wasm).digest('hex');
const out = [`Third-party licences of purs-repl-core.wasm (sha256 ${sha}).
It links the Haskell packages below (compiled to WebAssembly by GHC), the wasi-libc C library
and LLVM's compiler-rt builtins. ${packages.size} Haskell packages.
`];
for (const s of sections) out.push(`\n${'='.repeat(78)}\n${s.title}\n${'='.repeat(78)}\n\n${s.texts.join('\n').trimEnd()}\n`);
writeFileSync(join(here, 'purs-repl-core.licenses.txt'), out.join(''));
console.error(`${sections.length} sections, ${packages.size} Haskell packages` +
  (missing.length ? `; GHC licence for: ${missing.join(', ')}` : ''));
