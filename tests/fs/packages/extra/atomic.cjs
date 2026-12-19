'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const installed = createRequire(path.resolve(process.argv[2], '..', 'package.json'));
const write = installed('write-file-atomic');
async function main() {
  const seen = new Set();
  const file = path.resolve('record');
  const options = {
    fsync: true, mode: 0o600, chown: false,
    tmpfileCreated(name) {
      assert.equal(path.dirname(path.resolve(name)), process.cwd());
      assert.ok(fs.existsSync(name));
      seen.add(name);
    },
  };
  write.sync(file, 'test', options);
  assert.equal(fs.readFileSync(file, 'utf8'), 'test');
  for (const data of ['αβγ', Buffer.from([0, 1, 255]), Buffer.alloc(128 * 1024, 88)]) {
    await write(file, data, options);
    assert.deepEqual(fs.readFileSync(file), Buffer.from(data));
  }
  await Promise.all(['first', 'second', 'third'].map(data => write(file, data, options)));
  assert.equal(fs.readFileSync(file, 'utf8'), 'third');
  assert.deepEqual(fs.readdirSync('.'), ['record']);
  console.log('atomic', seen.size, fs.statSync(file).mode & 0o777);
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
