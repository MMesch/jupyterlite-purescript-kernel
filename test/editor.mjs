// Completion (Tab) and inspection (Shift+Tab) through JupyterLab's kernel connection.
//   node test/editor.mjs [site-url]          (default http://localhost:8001)
import assert from 'node:assert/strict';
import { browser, openNotebook } from './cdp.mjs';

const site = process.argv[2] || 'http://localhost:8001';
const b = await browser();
await openNotebook(b, site, 'kernel-checks.ipynb');
const kernel = `__nb.sessionContext.session.kernel`;
const exec = code => b.evaluate(`${kernel}.requestExecute({ code: ${JSON.stringify(code)} }).done.then(m => m.content.status)`);
const complete = (code, pos = code.length) =>
  b.evaluate(`${kernel}.requestComplete({ code: ${JSON.stringify(code)}, cursor_pos: ${pos} }).then(m => m.content)`);
const inspect = (code, pos) =>
  b.evaluate(`${kernel}.requestInspect({ code: ${JSON.stringify(code)}, cursor_pos: ${pos}, detail_level: 0 }).then(m => m.content)`);

assert.equal(await exec('import Data.Array (range)'), 'ok');
assert.equal(await exec('squareAll :: Array Int -> Array Int\nsquareAll = map (\\x -> x * x)'), 'ok');

let c = await complete('ran');
assert.deepEqual([c.matches, c.cursor_start, c.cursor_end], [['range'], 0, 3]);
c = await complete('xs = 1\nmap squ');
assert.deepEqual([c.matches, c.cursor_start], [['squareAll'], 11]);
c = await complete('import Data.Ma');
assert.ok(c.matches.includes('Data.Maybe') && c.cursor_start === 7, JSON.stringify(c));
// core modules whose interfaces are not loaded yet are offered too
c = await complete('import Data.Argonaut.Co');
assert.ok(c.matches.includes('Data.Argonaut.Core') && c.cursor_start === 7, JSON.stringify(c));
// record fields, from the record's type
assert.equal(await exec('person = { name: "Alice", born: 1990, address: { city: "Springfield", zip: 12345 } }'), 'ok');
c = await complete('person.na');
assert.deepEqual([c.matches, c.cursor_start], [['name'], 7]);
c = await complete('person.');
assert.deepEqual(c.matches, ['address', 'born', 'name']);
c = await complete('show person.address.c');
assert.deepEqual([c.matches, c.cursor_start], [['city'], 20]);
console.log('record completion ok:', JSON.stringify((await complete('person.')).matches));
console.log('completion ok:', JSON.stringify((await complete('map squ')).matches));

let i = await inspect('map squareAll xs', 6);
assert.equal(i.found, true);
assert.equal(i.data['text/plain'], 'squareAll :: Array Int -> Array Int');
i = await inspect('range 1 3', 2);
assert.match(i.data['text/plain'], /^range :: Int -> Int -> Array Int/);
i = await inspect('xs :: Array Int', 7);
assert.match(i.data['text/plain'], /^Array kind: Type -> Type/);
i = await inspect('   ', 1);
assert.equal(i.found, false);
console.log('inspect ok:', i.found, '|', (await inspect('map squareAll xs', 6)).data['text/plain']);
console.log('editor checks passed');
b.close();
process.exit(0);
