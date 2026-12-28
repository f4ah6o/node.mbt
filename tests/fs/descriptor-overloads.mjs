import fs from 'node:fs';
import assert from 'node:assert/strict';

// Give every overload the same initial cursor, destination and byte views.
// The harness compares the return count, original view identity, bytes in
// the view and file, and the exact diagnostic for rejected combinations.
function inputs(view) {
  return [
    [view], [view, 2], [view, 1, 2], [view, undefined, undefined, 0],
    [view, null, 1, 2], [view, null], [view, {}, 1, 1],
    [view, { offset: 1, length: 2, position: 1 }],
    [view, { offset: null }], [view, { length: null }],
    [view, { offset: -1, length: 0 }], [view, { offset: 8, length: 0 }],
    [view, { offset: 7 }], [view, { offset: 1, length: 100 }],
    ...[1.2, '1', true, -1].map(length => [view, { length }]),
    ...[1n, '1', 1.5, -2].map(position => [view, 1, 2, position]),
    [view, 0, 0, '1'], [view, {}, 1], [view, []],
    [view, { position: undefined, length: 0 }], [view, 1, 2, undefined],
    [view, 0, null, 0], [Buffer.alloc(0), 1, 1, 0], [Buffer.alloc(0), 1, 0, 0],
    [new DataView(new ArrayBuffer(4)), { offset: 1, length: 1 }],
    [null], [undefined], [{}], [true], [{ buffer: null }], [{ buffer: 42 }],
    [{ buffer: undefined }], [{ buffer: view, offset: 1, length: 1 }],
    [{ buffer: view, offset: 0, length: 2, position: 1 }],
    [new Uint16Array(2), { offset: 1, length: 2 }],
    ['ff', 'hex'], ['ff', null, 'hex'], ['abc', 0, 'hex'], ['ab', 0, 'unknown']
  ];
}

async function transfer(method, mode, file, args) {
  if (mode === 'sync') return [fs[method + 'Sync'](file.fd, ...args), args[0]];
  if (mode === 'handle') {
    const result = await file[method](...args);
    return [method === 'read' ? result.bytesRead : result.bytesWritten, result.buffer];
  }
  return new Promise((resolve, reject) => {
    fs[method](file.fd, ...args, (error, count, buffer) => {
      if (error) reject(error);
      else resolve([count, buffer]);
    });
  });
}
const print = (...row) => console.log(JSON.stringify(row));
const diagnostic = error => [error.name, error.code, error.message];
for (const method of ['read', 'write']) {
  for (const mode of ['callback', 'sync', 'handle']) {
    const view = Buffer.alloc(4);
    for (const [index, args] of inputs(view).entries()) {
      view.set([49, 50, 51, 52]);
      fs.writeFileSync('sample', 'abcdefgh');
      const file = await fs.promises.open('sample', 'r+');
      let result;
      try {
        const [count, buffer] = await transfer(method, mode, file, args);
        const contents = ArrayBuffer.isView(buffer) ?
          Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength).subarray(0, 9).toString('hex') : buffer;
        result = [count, contents, buffer?.byteLength, buffer === args[0]];
      } catch (error) {
        result = diagnostic(error);
      } finally {
        await file.close();
      }
      print(method, mode, index, result, fs.readFileSync('sample', 'hex'));
    }
  }
}

// Multiple invalid arguments make validation order externally observable.
// Every call must throw before dispatching any I/O.
function invalid(methods, cases) {
  for (const method of methods) {
    for (const [index, args] of cases.entries()) {
      assert.throws(() => fs[method](...args), error => {
        print(method, index, diagnostic(error));
        return true;
      });
    }
  }
}
invalid(['fchown', 'fchownSync'], [
  [null, undefined, undefined], [null, 1, true], [null, 1, 0], [-1, 1, 1],
  [null, 1, 0, 1], [null, 1, 1, () => {}], [-1, 1, null], [-1, undefined, undefined]
]);
invalid(['read', 'write', 'readv', 'writev'], [
  [null, Buffer.alloc(2), 0, 1, 0], [-1, null], [null, 2], [1, { buffer: null }, 1],
  [0, 'bad', 2, 2, 1], [0, 0, 1, 2, 1], [1, Buffer.alloc(1), 0, 1, 0]
]);
// The JS overloads and binding validators can expose the same code and
// message but different Error.prototype.toString results.
for (const method of ['read', 'write', 'readv', 'writev', 'close', 'fsync', 'fstat']) {
  const data = method.endsWith('v') ? [[Buffer.alloc(1)]] :
    method === 'read' || method === 'write' ? [Buffer.alloc(1), 0, 1, null] : [];
  for (const fd of [-1, 'bad', 1.5, 2 ** 31, null]) {
    for (const sync of [true, false]) {
      const name = sync ? method + 'Sync' : method;
      const args = sync ? data : [...data, () => assert.fail('invalid fd was submitted')];
      assert.throws(() => fs[name](fd, ...args), error => {
        print(name, fd, error.code, String(error));
        return true;
      });
    }
  }
}
console.log('done');
