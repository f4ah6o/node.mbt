// Flags: --experimental-stream-iter
import assert from 'node:assert/strict';
import { open, readFile, writeFile } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
const target = 'test-file';
await writeFile(target, Buffer.alloc(12, 46));
const handle = await open(target, 'r+');
for (const method of ['pull', 'pullSync', 'writer']) {
  const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(handle), method);
  console.log('method', method, d.value.name, d.value.length, d.enumerable);
}
const delayed = handle.pull({ start: 1, limit: 9, chunkSize: 4 });
const writer = handle.writer({ start: 2, limit: 6, chunkSize: 2 });
assert.equal(writer.writeSync('ABC'), false);
assert.equal(writer.writeSync('AB'), true);
const pending = [writer.write('C'), writer.writev(new Set(['D', 'E', 'F']))];
await assert.rejects(writer.write('G'), { code: 'ERR_OUT_OF_RANGE' });
assert.equal(writer.endSync(), -1);
assert.throws(() => handle.pullSync(), { code: 'ERR_INVALID_STATE' });
console.log('queued', JSON.stringify(await Promise.all(pending)), await writer.end(), writer.endSync());
const chunks = [];
for await (const batch of delayed) {
  assert.throws(() => handle.writer(), { code: 'ERR_INVALID_STATE' });
  for (const chunk of batch) chunks.push([chunk.constructor.name, chunk.toString()]);
}
console.log('read', JSON.stringify(chunks));
const segments = [...handle.pullSync({ start: 2, chunkSize: 3, limit: 6 })].flat();
console.log('sync', segments.map(b => b.toString()).join('/'));
const controller = new AbortController();
controller.abort(new Error('cancelled'));
const stopped = handle.pull({ signal: controller.signal });
await assert.rejects(stopped[Symbol.asyncIterator]().next(), /cancelled/);
const disposable = handle.writer();
const reason = new Error('not written');
const rejected = [disposable.write('x'), disposable.writev(['y']), disposable.end()];
disposable.fail(reason);
for (const result of await Promise.allSettled(rejected)) {
  assert.equal(result.status, 'rejected');
  assert.equal(result.reason, reason);
}
assert.throws(() => handle.writer(), { code: 'ERR_INVALID_STATE' });
await new Promise(resolve => setImmediate(resolve));
const next = handle.writer({ start: 9, autoClose: true });
assert.equal(next.writevSync(['G', 'H']), true);
assert.equal(next.endSync(), 2);
await assert.rejects(handle.stat(), { code: 'EBADF' });
const body = await readFile(target);
assert.equal(body.toString(), '..ABCDEF.GH.');
console.log('file', body.toString(), crc32(body));
console.log('done');
