'use strict';

const assert = require('node:assert/strict');
const { inspect } = require('node:util');
const { pathToFileURL } = require('node:url');

// Use the same user-provided stack on both engines. A stack-looking line
// in the message isn't a frame and rendering must not mutate the error.
const cwd = process.cwd();
const message = 'red\n    at user (/node_modules/example/file:1:1)\nblue';
const err = new Error(message);
const original = [
  'Error: ' + message,
  '    at read (node:fs:53:4)',
  '    at node:events:331:8',
  '    at run (node:not_a_builtin:10:12)',
  '    at f (' + cwd + '/node_modules/@scope/p/lib/x.js:2:5)',
  '    at ' + pathToFileURL(cwd + '/src/main.mjs').href + ':45:12',
  '    at /outside/node_modules/a/node_modules/b/entry.js:2:4',
  '    at /outside/my_node_modules/c/main.cjs:10:7',
].join('\n');
err.stack = original;
for (const colors of [false, true]) {
  process.stdout.write(JSON.stringify(inspect(err, { colors })) + '\n');
  assert.strictEqual(err.stack, original);
  process.env.FORCE_COLOR = colors ? '1' : '0';
  for (const [fn, actual, expected, ...extra] of [
    ['strictEqual', 0, -0],
    ['strictEqual', 42, 55],
    ['strictEqual', 'sea sunset', 'sea sunrise'],
    ['strictEqual', 'a string that wraps here!', true],
    ['deepStrictEqual', { one: [2, 3, 4], same: 1 }, { one: [2, 'x', 4], same: 1 }],
    ['partialDeepStrictEqual', [1, 2, 4, 5], [2, 3, 5]],
    ['deepStrictEqual', [1, 2, 3, 5], [1, 2, 4, 5], 'values'],
    ['strictEqual', 'x'.repeat(90), 'x'.repeat(89) + 'z'],
  ]) {
    try {
      assert[fn](actual, expected, ...extra);
      throw new Error('missing expected assertion');
    } catch (e) {
      assert.strictEqual(e.code, 'ERR_ASSERTION');
      process.stdout.write(JSON.stringify([colors, fn, e.operator, e.message]) + '\n');
    }
  }
}
