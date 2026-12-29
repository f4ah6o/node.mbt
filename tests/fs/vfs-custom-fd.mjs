// Flags: --experimental-vfs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { MemoryProvider, create } from 'node:vfs';

const calls = [];
class ShortWrites extends MemoryProvider {
  openSync(...args) {
    const file = super.openSync(...args);
    return new Proxy(file, {
      get(target, key) {
        const method = Reflect.get(target, key, target);
        if (typeof method !== 'function') return method;
        return function (...args) {
          if (['read', 'readSync', 'write', 'writeSync'].includes(key)) {
            calls.push([key, ...args]);
            if (key === 'writeSync' || key === 'write') args[2] = Math.min(args[2], 2);
          }
          return Reflect.apply(method, target, args);
        };
      },
    });
  }
}
const store = new ShortWrites();
const volume = create(store, { emitExperimentalWarning: false });
const path = volume.mount() + '/record';
const fd = fs.openSync(path, 'w+');
function callback(method, ...args) {
  return new Promise((resolve, reject) => {
    fs[method](fd, ...args, (err, n, view) => err ? reject(err) : resolve([n, view]));
  });
}
try {
  const src = Buffer.from('abcde');
  fs.writeFileSync(fd, src);
  assert.deepEqual(calls.splice(0), [
    ['writeSync', src, 0, 5, null],
    ['writeSync', src, 2, 3, null],
    ['writeSync', src, 4, 1, null],
  ]);
  await callback('writeFile', src);
  assert.deepEqual(calls.splice(0), [
    ['write', src, 0, 5, null],
    ['write', src, 2, 3, null],
    ['write', src, 4, 1, null],
  ]);

  const dst = new Uint8Array(7).subarray(1, 6);
  assert.equal(fs.readSync(fd, dst, 1, 3, 0), 3);
  assert.equal(calls[0][1], dst);
  assert.deepEqual(calls.splice(0), [['readSync', dst, 1, 3, 0]]);
  assert.deepEqual([...dst], [0, 97, 98, 99, 0]);
  const [count, returned] = await callback('read', dst, { offset: 2, length: 2, position: 3 });
  assert.equal(returned, dst);
  assert.equal(count, 2);
  assert.equal(calls[0][1], dst);
  assert.deepEqual(calls.splice(0), [['read', dst, 2, 2, 3]]);
  assert.deepEqual([...dst], [0, 97, 100, 101, 0]);

  const view = new Uint8Array([1, 65, 66, 2]).subarray(1, 3);
  assert.throws(() => fs.writeSync(fd, view, 0, 2, 0), TypeError);
  await assert.rejects(callback('writeFile', view), TypeError);
  assert.equal(calls[0][1], view);
  assert.equal(calls[1][1], view);
  assert.deepEqual(calls.splice(0), [
    ['writeSync', view, 0, 2, 0], ['write', view, 0, 2, null],
  ]);
  // Whole synchronous writes to a numeric fd convert the exact byte range.
  fs.writeFileSync(fd, view);
  assert.ok(Buffer.isBuffer(calls[0][1]));
  assert.deepEqual(calls.splice(0), [['writeSync', Buffer.from('AB'), 0, 2, null]]);
  assert.equal(fs.readFileSync(path, 'utf8'), 'abcdeabcdeAB');
  assert.equal(fs.fstatSync(fd).size, 12);
} finally {
  fs.closeSync(fd);
  volume.unmount();
}

const memory = new MemoryProvider();
memory.writeFileSync('/file', 'before');
const mounted = create(memory, { emitExperimentalWarning: false });
const file = mounted.mount() + '/file';
try {
  const data = new Uint8Array([1, 2]);
  await assert.rejects(fs.promises.appendFile(file, data), TypeError);
  assert.equal(fs.readFileSync(file, 'utf8'), 'before');
  assert.throws(() => fs.writeFileSync(file, data), TypeError);
  assert.equal(fs.statSync(file).size, 0);
  await fs.promises.writeFile(file, Buffer.from('after'));
  assert.equal(fs.readFileSync(file, 'utf8'), 'after');
} finally {
  mounted.unmount();
}
console.log('done');
