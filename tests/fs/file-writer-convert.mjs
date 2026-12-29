// Flags: --experimental-stream-iter
import assert from 'node:assert/strict';
import { open, readFile } from 'node:fs/promises';

const file = await open('converted', 'w+');
for (const value of [null, 1, 'x', [], () => {}]) {
  assert.throws(() => file.writer(value), { code: 'ERR_INVALID_ARG_TYPE' });
}
const writer = file.writer({ chunkSize: 2 ** 32 });
for (const [method, args] of [
  ['write', [Symbol('a')]],
  ['writev', [['ok', Symbol('b')]]],
  ['writevSync', ['abc']],
  ['write', ['x', 42]],
  ['end', [{ signal: null }]],
]) {
  assert.throws(() => writer[method](...args), error => {
    console.log(method, error.name, error.code, error.message);
    return error.code === 'ERR_INVALID_ARG_TYPE';
  });
}
const calls = [];
const sequence = {
  get [Symbol.iterator]() {
    calls.push('get');
    return function* () {
      assert.equal(this, sequence);
      calls.push('iterate');
      yield new Uint16Array([65, 66]);
      yield new DataView(new ArrayBuffer(2));
      yield Buffer.from('!');
    };
  },
};
assert.equal(writer.writeSync(new Uint8Array([88])), true);
await writer.writev(sequence);
assert.deepEqual(calls, ['get', 'iterate']);
assert.equal(writer.writevSync([new Int8Array([-2, 1]), new ArrayBuffer(1)]), true);
await writer.write(new Uint8ClampedArray([7, 8]));
const expected = 'X65,66[object DataView]!-2,1[object ArrayBuffer]7,8';
assert.equal(await writer.end(), expected.length);
assert.equal(await readFile('converted', 'utf8'), expected);
const batches = [...file.pullSync({ chunkSize: 2 ** 32, start: 0, limit: 1 })];
assert.equal(batches[0][0].toString(), 'X');
await file.close();
console.log('done');
