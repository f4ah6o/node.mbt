'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');

async function write(api, operation, size, flush) {
  const file = 'target';
  fs.writeFileSync(file, 'seed');
  const handle = api === 'fd' || api === 'handle' ? await fs.promises.open(file, 'r+') : null;
  const controller = new AbortController();
  const options = { signal: controller.signal, flush };
  const bytes = Buffer.alloc(size, 97);
  try {
    let pending;
    if (api === 'handle') pending = handle[operation](bytes, options);
    else if (api === 'promise') pending = fs.promises[operation](file, bytes, options);
    else pending = new Promise((resolve, reject) => {
      fs[operation](handle?.fd ?? file, bytes, options, err => err ? reject(err) : resolve());
    });
    controller.abort('stop');
    const chunk = 512 * 1024;
    if (api === 'fd' || (api === 'handle' && size <= chunk)) {
      await pending;
    } else {
      await assert.rejects(pending, { code: 'ABORT_ERR', cause: 'stop' });
    }
    const prefix = !handle && operation === 'appendFile' ? Buffer.from('seed') : Buffer.alloc(0);
    let written = size;
    if (!handle && (flush || (api === 'promise' && size > chunk))) written = 0;
    if (api === 'handle') written = Math.min(size, chunk);
    const expected = Buffer.concat([prefix, bytes.subarray(0, written)]);
    assert.ok(fs.readFileSync(file).equals(expected), [api, operation, size, flush].join(' '));
  } finally {
    await handle?.close();
  }
}

async function main() {
  for (const api of ['callback', 'promise', 'fd', 'handle']) {
    for (const operation of ['writeFile', 'appendFile']) {
      for (const size of [17, 512 * 1024, 512 * 1024 + 1]) {
        for (const flush of [false, true]) await write(api, operation, size, flush);
      }
    }
  }
  // An actual open error wins even when the caller aborts immediately.
  const controller = new AbortController();
  const pending = fs.promises.writeFile('missing/item', 'text', { signal: controller.signal });
  controller.abort('stop');
  await assert.rejects(pending, { code: 'ENOENT', syscall: 'open', path: 'missing/item' });
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
