// PureScript registry access with browser APIs only (fetch, WebCrypto, DecompressionStream,
// Cache API): resolve packages against a package set, fetch and verify tarballs, read their
// files. Also runs under node (tests), where the Cache API is absent.

const RAW = 'https://raw.githubusercontent.com/purescript';
const TARBALLS = 'https://packages.registry.purescript.org';
const CACHE = 'lite-fp-purescript-registry-v1';

// Everything fetched here is immutable for a given URL (versioned tarballs, a released package
// set; index/metadata entries of published versions never change), so cache-first is fine.
async function cachedFetch(url) {
  const cache = globalThis.caches ? await caches.open(CACHE) : undefined;
  const hit = await cache?.match(url);
  if (hit) return hit;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  await cache?.put(url, res.clone());
  return res;
}

// registry-index layout: 1/a, 2/ab, 3/a/abc, ab/cd/abcd...
function indexPath(name) {
  if (name.length <= 2) return `${name.length}/${name}`;
  if (name.length === 3) return `3/${name[0]}/${name}`;
  return `${name.slice(0, 2)}/${name.slice(2, 4)}/${name}`;
}

const sets = new Map();
export async function packageSet(version) {
  if (!sets.has(version)) {
    sets.set(version, cachedFetch(`${RAW}/registry/main/package-sets/${version}.json`).then(r => r.json()));
  }
  return sets.get(version);
}

async function manifest(name, version) {
  const text = await (await cachedFetch(`${RAW}/registry-index/main/${indexPath(name)}`)).text();
  const m = text.trim().split('\n').map(l => JSON.parse(l)).find(l => l.version === version);
  if (!m) throw new Error(`${name}@${version} is not in the registry index`);
  return m;
}

/**
 * Packages to install for `names`, with dependencies, versions from the package set.
 * Packages in `have` (name -> version) and their dependencies are skipped.
 */
export async function resolve(setVersion, names, have) {
  const set = await packageSet(setVersion);
  const resolved = new Map();
  const queue = [...names];
  while (queue.length) {
    const name = queue.shift();
    if (resolved.has(name) || have.has(name)) continue;
    const version = set.packages[name];
    if (!version) throw new Error(`${name} is not in package set ${setVersion}`);
    const m = await manifest(name, version);
    resolved.set(name, version);
    queue.push(...Object.keys(m.dependencies ?? {}));
  }
  return resolved;
}

async function sha256Sri(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return 'sha256-' + btoa(String.fromCharCode(...digest));
}

/** Fetch and verify a package tarball; returns its files as {path: Uint8Array}. */
export async function fetchPackage(name, version) {
  const meta = await (await cachedFetch(`${RAW}/registry/main/metadata/${name}.json`)).json();
  const expected = meta.published?.[version]?.hash;
  if (!expected) throw new Error(`no published hash for ${name}@${version}`);
  const bytes = new Uint8Array(await (await cachedFetch(`${TARBALLS}/${name}/${version}.tar.gz`)).arrayBuffer());
  const actual = await sha256Sri(bytes);
  if (actual !== expected) throw new Error(`hash mismatch for ${name}@${version}`);
  const tar = new Uint8Array(await new Response(
    new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
  return { files: untar(tar), size: bytes.length };
}

/** Minimal tar reader: regular files, ustar prefixes and pax `path` records. */
export function untar(tar) {
  const files = {};
  const text = (a, b) => new TextDecoder().decode(tar.subarray(a, b)).replace(/\0.*$/s, '');
  let pos = 0;
  let paxPath;
  while (pos + 512 <= tar.length) {
    if (tar[pos] === 0) break;  // end-of-archive blocks
    const size = parseInt(text(pos + 124, pos + 136).trim() || '0', 8);
    const type = String.fromCharCode(tar[pos + 156] || 48);
    const prefix = text(pos + 345, pos + 500);
    let path = paxPath ?? (prefix ? `${prefix}/${text(pos, pos + 100)}` : text(pos, pos + 100));
    const body = tar.subarray(pos + 512, pos + 512 + size);
    paxPath = undefined;
    if (type === 'x') {
      const m = new TextDecoder().decode(body).match(/^\d+ path=(.*)$/m);
      if (m) paxPath = m[1];
    } else if (type === '0' || type === '7') {
      files[path] = body.slice();
    }
    pos += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}
