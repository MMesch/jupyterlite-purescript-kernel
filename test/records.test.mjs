import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordLabels } from '../lib/records.js';

test('labels of closed and open records', () => {
  assert.deepEqual(recordLabels('{ born :: Int, name :: String }'), ['born', 'name']);
  assert.deepEqual(recordLabels('forall r. { name :: String | r }'), ['name']);
});

test('only the outer record, also with nested records and functions', () => {
  assert.deepEqual(recordLabels('{ address :: { city :: String, zip :: Int }, name :: String }'), ['address', 'name']);
  assert.deepEqual(recordLabels('{ f :: Int -> { inner :: Int } }'), ['f']);
});

test('no labels for other types; quoted labels are left out', () => {
  assert.deepEqual(recordLabels('Array Int'), []);
  assert.deepEqual(recordLabels('{ "first name" :: String, age :: Int }'), ['age']);
});
