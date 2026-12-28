'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

if (process.argv[2] === 'child') {
  exercise().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  // Queue the read and write on one worker. This makes the boundary between
  // requests observable without guessing when a timer might run.
  const child = spawnSync(process.execPath, [__filename, 'child'], {
    env: { UV_THREADPOOL_SIZE: '1', LANG: 'C.UTF-8', TZ: 'UTC', PATH: '/nonexistent' },
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  assert.ok(child.stdout.endsWith('complete\n'));
  process.stdout.write(child.stdout);
  console.log('done');
}

async function exercise() {
  const file = 'document';
  const chunk = 512 * 1024;
  for (const method of ['callback', 'promise']) {
    for (const size of [0, 13, chunk, chunk + 1]) {
      const initial = Buffer.alloc(size, 65);
      const changed = Buffer.alloc(size + 1, 66);
      for (const kind of ['binary', 'text', 'buffer']) {
        fs.writeFileSync(file, initial);
        const options = {};
        if (kind === 'buffer') options.buffer = Buffer.alloc(size + 16);
        if (kind === 'text') options.encoding = 'utf8';
        const order = [];
        const read = method === 'promise' ? fs.promises.readFile(file, options) :
          new Promise((resolve, reject) => {
            fs.readFile(file, options, (error, data) => error ? reject(error) : resolve(data));
          });
        const write = new Promise((resolve, reject) => {
          fs.writeFile(file, changed, error => error ? reject(error) : resolve());
        });
        const [value] = await Promise.all([
          read.then(data => { order.push('read'); return data; }),
          write.then(() => order.push('write')),
        ]);
        const bytes = Buffer.from(value);
        if (size <= chunk && kind !== 'buffer') {
          assert.ok(bytes.equals(initial));
          assert.deepEqual(order, ['read', 'write']);
        } else {
          assert.ok(bytes.length >= size && bytes.length <= changed.length);
          assert.ok(bytes.equals(changed.subarray(0, bytes.length)));
        }
        console.log(method, size, kind, bytes.length, order.join(','));
      }
    }
  }
  console.log('complete');
}
