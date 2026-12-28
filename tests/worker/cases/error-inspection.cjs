'use strict';

const assert = require('node:assert/strict');
const { inspect } = require('node:util');
const { Worker } = require('node:worker_threads');

class Problem extends TypeError {}
const value = new Problem('missing');
let reads = 0;
Object.defineProperty(value, 'stack', {
  enumerable: true,
  get() { reads++; throw new Error('unavailable'); },
});
assert.equal(inspect(value), '[Problem [TypeError]: missing]');
assert.equal(reads, 1);

const detail = new Error('visible');
detail.stack = { input: detail };
assert.equal(inspect(detail), '[Error: visible\n    {\n      input: [Circular *1]\n    }]');
const inner = new Error('inner');
const outer = new TypeError('outer', { cause: inner });
const shared = ['one', 'two', 'three', 'four'].map(name => '\n    at ' + name).join('');
inner.stack = 'Error: inner' + shared;
outer.stack = 'TypeError: outer' + shared;
const shown = inspect(outer);
assert(shown.includes('    ... 2 lines matching cause stack trace ...'));
assert(shown.includes('[cause]: Error: inner\n      at one\n      at two'));
assert.equal(inner.stack, 'Error: inner' + shared);
assert.equal(outer.stack, 'TypeError: outer' + shared);

const worker = new Worker(`
  const error = new DOMException('missing', 'AbortError');
  Object.defineProperty(error, 'stack', {
    get() { throw new Error('unavailable'); }
  });
  throw error;
`, { eval: true });
const failures = [];
worker.on('error', error => failures.push(error));
worker.once('exit', code => {
  assert.equal(code, 1);
  assert.deepEqual(failures, ['[DOMException [AbortError]: missing]']);
  console.log(reads, failures[0]);
});
