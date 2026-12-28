'use strict';
const fs = require('node:fs');
const { promisify } = require('node:util');
const assert = require('node:assert/strict');

const values = [null, 1, 3n, {}, Symbol('s'), new ArrayBuffer(2),
  new DataView(new Uint8Array([1, 2, 3]).buffer, 1), new Int16Array([260, 2]),
  ['a', 'b'], [1, 2], { async *[Symbol.asyncIterator]() { yield 'x'; yield Buffer.from('y'); } }];
const cases = values.map(data => ['out', data, {}]);
for (const opts of [{ mode: -1 }, { mode: 'bad' }, { flag: 'bad' }, { flag: 0 },
  { flag: '' }, { flush: 'yes' }, { signal: null }, { encoding: 'unknown' }]) {
  for (const data of [false, 'text', Buffer.from('text')]) cases.push(['out', data, opts]);
}
for (const file of [null, 'bad\0file', -1]) {
  for (const data of [false, 'text']) cases.push([file, data, { flag: 'bad' }]);
}

async function run() {
  for (const op of ['writeFile', 'appendFile']) {
    for (const mode of ['sync', 'callback', 'promise', 'handle']) {
      for (const [index, [file, data, opts]] of cases.entries()) {
        if (mode === 'handle' && file !== 'out') continue;
        fs.writeFileSync('out', 'seed');
        const handle = mode === 'handle' ? await fs.promises.open(file, 'r+') : null;
        let deferred = false;
        const row = [op, mode, index];
        try {
          if (mode === 'sync') fs[op + 'Sync'](file, data, opts);
          else if (mode === 'callback') {
            await new Promise((resolve, reject) => {
              fs[op](file, data, opts, error => error ? reject(error) : resolve());
              deferred = true;
            });
          } else {
            const pending = handle ? handle[op](data, opts) : fs.promises[op](file, data, opts);
            deferred = true;
            await pending;
          }
          row.push('ok');
        } catch (error) {
          row.push(deferred, error.name, error.code, String(error));
        } finally {
          if (handle) await handle.close();
        }
        // Invalid options or data must not truncate a file. Conversion of
        // an individual iterable chunk can fail after a successful open.
        row.push(fs.readFileSync('out').toString('hex'));
        console.log(JSON.stringify(row));
      }
    }
  }

  const write = fs.writeFile;
  const calls = [];
  fs.writeFile = (path, data, opts, callback) => {
    calls.push([path, data, opts]);
    write(path, data, opts, callback);
  };
  try {
    fs.writeFileSync('out', 'start');
    const opts = Object.freeze({ flag: 0 });
    await promisify(fs.appendFile)('out', 'a', opts);
    assert.equal(fs.readFileSync('out', 'utf8'), 'starta');
    await fs.promises.writeFile('out', 'b', opts);
    await fs.promises.appendFile('out', 'c', opts);
    assert.equal(fs.readFileSync('out', 'utf8'), 'bc');
    assert.deepEqual(calls, [['out', 'a', { flag: 'a' }]]);
  } finally { fs.writeFile = write; }
  console.log('done');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
