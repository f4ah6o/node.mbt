'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

if (process.argv[2] === 'child') {
  const initial = process.argv.slice();
  const { getOptionValue } = require('internal/options');
  const rows = [];
  const read = () => {
    const current = fs.readFileSync('/proc/self/cmdline', 'utf8').split('\0', 1)[0];
    assert.equal(process.title, current);
    assert.equal(process.argv0, 'synthetic');
    assert.deepEqual(process.argv, initial);
    assert.equal(process.env.CHECK_ARGV, 'unchanged');
    assert.equal(getOptionValue('--title'), 'cli-fixture');
    rows.push([current.length, Buffer.byteLength(current), current.slice(0, 10)]);
  };
  read();
  assert.throws(() => { process.title = Symbol('fixture'); }, {
    name: 'TypeError', message: 'Cannot convert a Symbol value to a string',
  });
  assert.equal(process.title, '');
  read();
  const failure = new RangeError('conversion');
  assert.throws(() => {
    process.title = { toString() { process.title = 'nested'; throw failure; } };
  }, error => error === failure);
  assert.equal(process.title, '');
  read();
  assert.throws(() => { process.title = Object.create(null); }, {
    name: 'TypeError', message: 'Cannot convert object to primitive value',
  });
  const order = [];
  process.title = {
    toString() { order.push('string'); return {}; },
    valueOf() { order.push('number'); return 17; },
  };
  assert.deepEqual(order, ['string', 'number']);
  assert.equal(process.title, '17');
  read();
  for (const value of ['short', 'αβγ', 'prefix\0tail', '', 123, null, 'X'.repeat(4096), 'done']) {
    process.title = value;
    read();
  }
  console.log(JSON.stringify([rows, process.argv.slice(2), process.execArgv]));
} else {
  const result = spawnSync(process.execPath, [
    '--expose-internals', '--title', 'cli-fixture', __filename, 'child', 'two words', '日本語', 'x'.repeat(256),
  ], {
    argv0: 'synthetic', encoding: 'utf8', timeout: 5000,
    env: { PATH: '/nonexistent', LANG: 'C.UTF-8', TZ: 'UTC',
           NODE_OPTIONS: '--title=env-fixture', CHECK_ARGV: 'unchanged' },
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, '');
  assert.equal(result.status, 0);
  process.stdout.write(result.stdout);
}
