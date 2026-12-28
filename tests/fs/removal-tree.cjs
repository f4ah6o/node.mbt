'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHook } = require('node:async_hooks');
const { promisify } = require('node:util');

async function run() {
  fs.mkdirSync('outside');
  fs.writeFileSync('outside/leaf', 'retained');
  for (const [mode, remove] of [
    ['sync', fs.rmSync], ['callback', promisify(fs.rm)], ['promise', fs.promises.rm]
  ]) {
    for (const name of ['missing', 'empty', 'file']) {
      if (name === 'empty') fs.mkdirSync(name);
      if (name === 'file') fs.writeFileSync(name, 'abc');
      const requests = [];
      const hook = createHook({
        init(id, type) { if (type.startsWith('FSREQ')) requests.push(type); }
      }).enable();
      try {
        await remove(name, { recursive: true, force: name === 'missing' });
      } finally { hook.disable(); }
      console.log(mode, name, JSON.stringify(requests), fs.existsSync(name));
    }
    fs.mkdirSync('tree/child', { recursive: true });
    fs.symlinkSync('../outside', 'tree/link', 'dir');
    fs.symlinkSync('missing', 'tree/dangling');
    fs.symlinkSync('loop', 'tree/loop');
    fs.writeFileSync(Buffer.concat([Buffer.from('tree/child/'), Buffer.from([0xff])]), 'raw');
    const options = { recursive: true };
    const pending = remove(Buffer.from('tree'), options);
    options.recursive = false;
    await pending;
    assert.ok(!fs.existsSync('tree'));
    assert.equal(fs.readFileSync('outside/leaf', 'utf8'), 'retained');
  }
  console.log('done');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
