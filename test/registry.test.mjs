// Talks to the live PureScript registry; skip with OFFLINE=1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, fetchPackage } from '../assets-src/registry.js';

const skip = !!process.env.OFFLINE;

test('resolves a package against the set, skipping installed ones', { skip }, async () => {
  const have = new Map([['prelude', '6.0.3'], ['maybe', '6.0.1']]);
  const r = await resolve('87.0.0', ['either'], have);
  assert.ok(r.has('either'));
  assert.ok(!r.has('prelude') && !r.has('maybe'));
});

test('fetches, verifies and unpacks a tarball', { skip }, async () => {
  const { files, size } = await fetchPackage('either', '6.1.1');
  assert.ok(size > 1000);
  const paths = Object.keys(files);
  assert.ok(paths.some(p => /^either-6\.1\.1\/src\/Data\/Either\.purs$/.test(p)), paths.join(', '));
});
