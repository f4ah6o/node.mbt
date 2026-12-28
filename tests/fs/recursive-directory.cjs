'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const hooks = require('node:async_hooks');

fs.mkdirSync('tree/a/b', { recursive: true });
fs.writeFileSync('tree/a/b/leaf', 'nested');
fs.symlinkSync('a', 'tree/alias');
fs.symlinkSync('missing', 'tree/broken');
fs.writeFileSync('tree/file', 'root');
const names = ['a', 'alias', 'broken', 'file', 'a/b', 'alias/b', 'a/b/leaf', 'alias/b/leaf'];

function read(api, root, options) {
  if (api === 'sync') return fs.readdirSync(root, options);
  if (api === 'promise') return fs.promises.readdir(root, options);
  return new Promise((resolve, reject) => {
    fs.readdir(root, options, (error, value) => error ? reject(error) : resolve(value));
  });
}

async function check(api) {
  const events = [];
  const trigger = hooks.executionAsyncId();
  const hook = hooks.createHook({
    init(id, type, parent) {
      if (type.startsWith('FSREQ')) events.push([type, parent === trigger]);
    },
  }).enable();
  let entries;
  try {
    entries = await read(api, './tree/', { recursive: true, withFileTypes: true });
  } finally { hook.disable(); }
  assert.deepEqual(events, api === 'sync' ? [] :
    [[api === 'callback' ? 'FSREQCALLBACK' : 'FSREQPROMISE', true]]);
  assert.equal(entries[1].isSymbolicLink(), true);
  assert.equal(entries[2].isSymbolicLink(), true);
  assert.deepEqual(entries.map(e => e.parentPath),
    ['./tree/', './tree/', './tree/', './tree/', 'tree/a', 'tree/alias', 'tree/a/b', 'tree/alias/b']);
  for (const encoding of ['hex', 'base64', 'buffer', 'utf8']) {
    const options = { encoding, recursive: true };
    const list = await read(api, 'tree', options);
    assert.deepEqual(list, names.map(name => encoding === 'buffer' ?
      Buffer.from(name) : Buffer.from(name).toString(encoding)));
  }
  for (const encoding of [0, false]) {
    assert.deepEqual(await read(api, 'tree', { encoding }), names.slice(0, 4));
    assert.deepEqual(await read(api, 'tree', { encoding, recursive: true }), names);
  }
  const seen = [];
  const observed = new Proxy({ recursive: true, encoding: 'utf8', withFileTypes: false }, {
    get(target, key) { seen.push(key); return target[key]; },
  });
  assert.deepEqual(await read(api, 'tree', observed), names);
  console.log(api, JSON.stringify(seen), JSON.stringify(events));
}

async function main() {
  for (const api of ['sync', 'callback', 'promise']) await check(api);
  const invalid = { recursive: 'yes' };
  assert.throws(() => fs.readdirSync('tree', invalid), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.throws(() => fs.readdir('tree', invalid, () => {}), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.deepEqual(await fs.promises.readdir('tree', invalid), names);
  await assert.rejects(fs.promises.readdir('tree/file', { recursive: true }),
    { code: 'ENOTDIR', syscall: 'scandir', path: 'tree/file' });

  // A non-UTF8 directory is still traversable even when its displayed
  // name uses the replacement character. Decode after reading its children.
  const raw = Buffer.from([0xff]);
  fs.mkdirSync('bytes');
  fs.mkdirSync(Buffer.concat([Buffer.from('bytes/'), raw]));
  const leaf = Buffer.concat([raw, Buffer.from('/item')]);
  fs.writeFileSync(Buffer.concat([Buffer.from('bytes/'), leaf]), 'content');
  assert.deepEqual(fs.readdirSync('bytes', { recursive: true }), ['�', '�/item']);
  assert.deepEqual(await fs.promises.readdir('bytes', { recursive: true, encoding: 'buffer' }),
    [raw, leaf]);
  fs.rmSync('bytes', { recursive: true });
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
