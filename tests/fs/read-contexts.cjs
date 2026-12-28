'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const hooks = require('node:async_hooks');
const file = 'sample';

// Record the provider graph with per-call IDs. Absolute async IDs depend
// on the test runner and module loading, but the parent edges do not.
async function observe(method, size, userBuffer, offset = 0) {
  fs.writeFileSync(file, Buffer.alloc(size, 88));
  const fd = method === 'borrow' ? fs.openSync(file, 'r') : undefined;
  const source = fd ?? file;
  const options = userBuffer ? { buffer: Buffer.alloc(size + 1) } : {};
  const events = [];
  const ids = new Map();
  const providers = new Set(['FSREQCALLBACK', 'FSREQPROMISE', 'FILEHANDLE', 'FILEHANDLECLOSEREQ', 'TickObject']);
  const hook = hooks.createHook({
    init(id, type, trigger) {
      if (!providers.has(type)) return;
      ids.set(id, ids.size + 1);
      events.push(['init', type, ids.get(trigger) || 0]);
    },
    before(id) {
      if (ids.has(id)) events.push(['before', ids.get(id)]);
    }
  });
  try {
    if (offset) assert.equal(fs.readSync(fd, Buffer.alloc(offset)), offset);
    hook.enable();
    const pending = method === 'promise' ? fs.promises.readFile(source, options) :
      new Promise((resolve, reject) => {
        fs.readFile(source, options, (err, data) => {
          events.push(['callback', ids.get(hooks.executionAsyncId())]);
          if (err) reject(err);
          else resolve(data);
        });
      });
    events.push('return');
    const data = await pending;
    hook.disable();
    assert.equal(data.length, size - offset);
    if (userBuffer) assert.equal(data.buffer, options.buffer.buffer);
    if (fd !== undefined) assert.equal(fs.fstatSync(fd).size, size);
    console.log(JSON.stringify([method, size, userBuffer, offset, events]));
  } finally {
    hook.disable();
    if (fd !== undefined) fs.closeSync(fd);
  }
}

async function main() {
  for (const method of ['callback', 'borrow', 'promise']) {
    for (const size of [0, 21, 512 * 1024 + 3]) {
      for (const userBuffer of [true, false]) await observe(method, size, userBuffer);
    }
  }
  await observe('borrow', 80, false, 17);
  // A read failure can finish a borrowed callback read with zero bytes.
  // The write-only descriptor must still belong to this caller afterwards.
  const fd = fs.openSync(file, 'a');
  try {
    const data = await new Promise((resolve, reject) => {
      fs.readFile(fd, (err, data) => err ? reject(err) : resolve(data));
    });
    assert.equal(data.length, 0);
    assert.equal(fs.writeSync(fd, '!'), 1);
  } finally {
    fs.closeSync(fd);
  }
  const handle = await fs.promises.open(file);
  await handle.close();
  for (const method of ['createReadStream', 'createWriteStream']) {
    assert.throws(() => handle[method](), error => {
      assert.match(String(error), /^RangeError \[ERR_OUT_OF_RANGE\]/);
      return true;
    });
    assert.throws(() => handle[method]({ fs }), { code: 'ERR_METHOD_NOT_IMPLEMENTED' });
  }
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
