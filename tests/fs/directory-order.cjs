'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const root = 'tree';

function readChildren() {
  const dir = fs.opendirSync(root);
  const names = [];
  try {
    let entry;
    while ((entry = dir.readSync())) names.push(entry.name);
  } finally {
    dir.closeSync();
  }
  return names;
}
async function walk(mode, bufferSize) {
  const options = { recursive: true, bufferSize };
  const dir = mode === 'sync' ? fs.opendirSync(root, options) :
    await fs.promises.opendir(root, options);
  const names = [];
  const record = entry => names.push(entry.parentPath + '/' + entry.name);
  if (mode === 'entries') {
    // The iterator keeps its own read and close operations.
    dir.read = dir.close = () => assert.fail('unexpected public dispatch');
    for await (const entry of dir) record(entry);
    assert.throws(() => dir.readSync(), { code: 'ERR_DIR_CLOSED' });
  } else {
    try {
      for (;;) {
        const entry = mode === 'sync' ? dir.readSync() : mode === 'promise' ? await dir.read() :
          await new Promise((resolve, reject) => dir.read((err, item) => {
            if (err) reject(err);
            else resolve(item);
          }));
        if (!entry) break;
        record(entry);
      }
    } finally {
      if (mode === 'sync') dir.closeSync();
      else await dir.close();
    }
  }
  return names;
}

async function queue(bufferSize, prime) {
  const dir = fs.opendirSync(root, { bufferSize });
  const events = [];
  try {
    if (prime) dir.readSync();
    const next = label => new Promise((resolve, reject) => {
      dir.read((error, entry) => {
        if (error) return reject(error);
        assert.ok(entry?.isDirectory());
        events.push(label);
        if (label === 'first') {
          try { events.push(dir.readSync() ? 'read' : 'end'); }
          catch (err) { events.push(String(err)); }
          process.nextTick(() => events.push('tick'));
        }
        resolve();
      });
    });
    const first = next('first');
    const second = next('second');
    events.push('return');
    await Promise.all([first, second]);
    assert.equal(events[0], 'return');
    if (!prime) assert.match(events[2], /ERR_DIR_CONCURRENT_OPERATION/);
    console.log(bufferSize, prime, JSON.stringify(events));
  } finally {
    await dir.close();
  }
}

async function main() {
  for (const name of ['red', 'green', 'blue', 'yellow']) {
    fs.mkdirSync(root + '/' + name, { recursive: true });
    fs.writeFileSync(root + '/' + name + '/leaf', 'x');
  }
  const parents = readChildren().map(name => root + '/' + name);
  // Expected order derives from the filesystem's own directory order.
  // With a full root batch the child entries follow all their parents.
  for (const mode of ['sync', 'promise', 'callback', 'entries']) {
    assert.deepEqual(await walk(mode, 1), parents.flatMap(name => [name, name + '/leaf']));
    assert.deepEqual(await walk(mode, 32), [...parents, ...parents.map(name => name + '/leaf')]);
  }
  for (const bufferSize of [1, 2, 32]) {
    for (const prime of [false, true]) await queue(bufferSize, prime);
  }
  assert.throws(() => fs.opendirSync('missing', { bufferSize: 0 }), { code: 'ENOENT' });
  await assert.rejects(fs.promises.opendir('missing', { bufferSize: 0 }), { code: 'ENOENT' });
  // An invalid option must release the opened directory every time.
  for (let i = 0; i < 96; i++) {
    assert.throws(() => fs.opendirSync(root, { bufferSize: 0 }), { code: 'ERR_OUT_OF_RANGE' });
  }
  const dir = fs.opendirSync(root, Object.create({ bufferSize: 0 }));
  dir.closeSync();
  assert.throws(() => dir.read(null), { code: 'ERR_DIR_CLOSED' });
  await assert.rejects(dir.close(), { code: 'ERR_DIR_CLOSED' });
  await dir[Symbol.asyncDispose]();
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
