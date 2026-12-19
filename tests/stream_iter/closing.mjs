import assert from 'node:assert/strict';
import {
  broadcast, bytes, bytesSync, from, push, shareSync, textSync, toReadable,
  toReadableSync, toStreamable, toAsyncStreamable,
} from 'node:stream/iter';

// A subscriber that is already waiting for EOF can acknowledge end inline.
for (const sync of [false, true]) {
  for (const count of [0, 1, 2]) {
    const { writer, broadcast: source } = broadcast();
    const readers = Array.from({ length: count }, () => source.push()[Symbol.asyncIterator]());
    const values = readers.map(reader => reader.next());
    const ends = readers.map(reader => reader.next());
    writer.writeSync('abc');
    const total = sync ? writer.endSync() : await writer.end();
    console.log('end', sync, count, total, writer.endSync(), source.consumerCount);
    for (const value of values) assert.deepStrictEqual([...(await value).value[0]], [97, 98, 99]);
    for (const end of ends) assert.equal((await end).done, true);
  }
}

// Synchronous entry points ignore signal entirely, including a throwing getter.
const options = { get signal() { throw Error('unexpected signal access'); } };
console.log('sync', textSync(shareSync('xyz', options).pull()), bytesSync('a', options).length);
toReadableSync([Buffer.of(1)], options).destroy();
for (const call of [() => push({ signal: 1 }), () => toReadable(from(''), { signal: 1 })]) {
  assert.throws(call, error => {
    console.log(error.code, error.message);
    return error.code === 'ERR_INVALID_ARG_TYPE';
  });
}

// Only top-level sources dispatch protocol conversions before the batch path.
const input = [Uint8Array.of(1)];
let reads = 0;
Object.defineProperty(input, toStreamable, { get() { reads++; return () => Uint8Array.of(2); } });
Object.defineProperty(input, toAsyncStreamable, { get() { reads++; return () => Uint8Array.of(3); } });
const asyncInput = (async function* () { yield input; })();
for (const data of [bytesSync(input), bytesSync([input]), await bytes(input),
                    await bytes([input]), await bytes(asyncInput)]) {
  console.log('bytes', data[0]);
}
console.log('protocol', reads);
