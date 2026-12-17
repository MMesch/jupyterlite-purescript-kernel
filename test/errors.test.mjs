import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatCompileError, summarizeCompileError, summarizeRuntimeError } from '../lib/errors.js';

// real purs output (from the check notebooks)
const typeError = 'Error found:\nin module \u001b[33m$PSCI\u001b[0m\nat cells/cell-1.purs:2:5 - 2:11 (line 2, column 5 - line 2, column 11)\n\n  Could not match type\n  \u001b[33m        \u001b[0m\n  \u001b[33m  String\u001b[0m\n  \u001b[33m        \u001b[0m\n  with type\n  \u001b[33m     \u001b[0m\n  \u001b[33m  Int\u001b[0m\n  \u001b[33m     \u001b[0m\n\nwhile checking that type \u001b[33mString\u001b[0m\n  is at least as general as type \u001b[33mInt\u001b[0m\nwhile checking that expression \u001b[33m\"oops\"\u001b[0m\n  has type \u001b[33mInt\u001b[0m\nin value declaration \u001b[33mx\u001b[0m\n\nSee https://github.com/purescript/documentation/blob/master/errors/TypesDoNotUnify.md for more information,\nor to contribute content related to this error.\n';
const internal = 'Error found:\nin module \u001b[33m$PSCI\u001b[0m\nat <internal>:0:0 - 0:0 (line 0, column 0 - line 0, column 0)\n\n  Unknown module \u001b[33mExcited\u001b[0m\n\n\nSee https://github.com/purescript/documentation/blob/master/errors/UnknownName.md for more information,\nor to contribute content related to this error.\n';
const fileModule = 'Error found:\nin module \u001b[33mCircles\u001b[0m\nat files/src/Circles.purs:9:1 - 9:7 (line 9, column 1 - line 9, column 7)\n\n  Unknown value \u001b[33mfoo\u001b[0m\n';

test('positions become cell / file / module places', () => {
  assert.match(formatCompileError(typeError), /^Error found:\nat cell \[1\], line 2, column 5\n/);
  assert.match(formatCompileError(fileModule), /at src\/Circles\.purs, line 9, column 1/);
  assert.match(formatCompileError(fileModule), /in module .*Circles/);  // real modules keep the line
  assert.match(formatCompileError('at user/Sketch.purs:3:1 - 3:4 (line 3, column 1 - line 3, column 4)'), /^at module Sketch, line 3, column 1$/);
});

test('the internal module and meaningless positions go, the docs link stays short', () => {
  const t = formatCompileError(internal);
  assert.doesNotMatch(t, /\$PSCI|<internal>|to contribute content/);
  assert.match(t, /See https:\/\/github\.com\/purescript\/documentation\/blob\/master\/errors\/UnknownName\.md$/);
});

test('a one-line summary without colours', () => {
  assert.equal(summarizeCompileError(typeError), 'Could not match type String with type Int');
  assert.equal(summarizeCompileError(internal), 'Unknown module Excited');
  assert.equal(summarizeCompileError(fileModule), 'Unknown value foo');
});

test('summaries stop at purs follow-up text', () => {
  const ambiguous = 'Error found:\nat <internal>:0:0 - 0:0 (line 0, column 0 - line 0, column 0)\n\n  No type class instance was found for\n  \u001b[33m  \u001b[0m\n  \u001b[33m  PSCI.Support.Eval t1\u001b[0m\n  \u001b[33m  \u001b[0m\n  The following instance partially overlaps the above constraint\n';
  assert.equal(summarizeCompileError(ambiguous), 'No type class instance was found for PSCI.Support.Eval t1');
});

test('runtime errors: the first line, for Python the last traceback line', () => {
  assert.equal(summarizeRuntimeError('Error: too big\n    at _crashWith (purescript/Partial.js:3:9)'), 'Error: too big');
  const python = 'PythonError: Traceback (most recent call last):\n  File "<exec>", line 1, in <module>\n    1 / 0\n    ~~^~~\nZeroDivisionError: division by zero\n\n    at Object.runPython (https://cdn.example.com/pyjs/dist/index.js:1:100)';
  assert.equal(summarizeRuntimeError(python), 'ZeroDivisionError: division by zero');
});
