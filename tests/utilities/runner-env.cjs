'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { run } = require('node:test');
const cwd = fs.mkdtempSync(path.resolve('env-'));
const files = ['env.cjs'];
async function check() {
  fs.writeFileSync(path.join(cwd, files[0]), `
    process.stderr.write('alpha\\r\\nbeta\\rgamma\\nlast');
    require('node:test')('environment', t => t.log('values', [
      process.env.VISIBLE, process.env.PARENT_ONLY, process.env.NODE_TEST_WORKER_ID
    ]));
  `);
  process.env.PARENT_ONLY = 'parent';
  for (const env of [5, [], 'invalid', false]) {
    assert.throws(() => run({ files, cwd, env }), error => {
      console.log(error.name, error.code, error.message);
      return error instanceof TypeError && error.code === 'ERR_INVALID_ARG_TYPE';
    });
  }
  assert.throws(() => run({ files, cwd, isolation: 'none', env: { a: 'b' } }), error => {
    console.log(error.name, error.code, error.message);
    return error.code === 'ERR_INVALID_ARG_VALUE';
  });
  const messages = [];
  const logs = [];
  for await (const { type, data } of run({ files, cwd, env: { VISIBLE: 'child' } })) {
    if (type === 'test:stderr') messages.push([data.file, data.message]);
    if (type === 'test:log') logs.push(data.data);
    if (type === 'test:fail') throw data.details.error;
  }
  assert.deepEqual(messages.map(entry => entry[1]), ['alpha\n', 'beta\n', 'gamma\n', 'last\n']);
  assert.deepEqual(logs, [['child', undefined, '1']]);
  console.log(JSON.stringify([messages, logs]));
}
check().finally(() => fs.rmSync(cwd, { recursive: true, force: true }));
