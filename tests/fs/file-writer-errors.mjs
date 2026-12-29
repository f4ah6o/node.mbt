// Flags: --experimental-stream-iter
import assert from 'node:assert/strict';
import { open, readFile, writeFile } from 'node:fs/promises';

const target = 'writer-file';
for (const start of [-1, 2]) {
  await writeFile(target, '........');
  const file = await open(target, 'r+');
  const writer = file.writer({ start, limit: 8 });
  const ac = new AbortController();
  const reason = new Error('cancel before execution');
  const first = writer.write('abc', { signal: ac.signal });
  const second = writer.writev(['x', 'y']);
  ac.abort(reason);
  await assert.rejects(first, error => error === reason);
  await second;
  await assert.rejects(writer.write('four'), { code: 'ERR_OUT_OF_RANGE' });
  assert.throws(() => file.pull(), { code: 'ERR_INVALID_STATE' });
  await writer.write('!');
  assert.equal(await writer.end(), 3);
  await file.close();
  const data = await readFile(target, 'utf8');
  assert.equal(data, start < 0 ? 'xy!.....' : '.....xy!');
  console.log('cancelled', start, data);
}

const file = await open(target, 'r');
const writer = file.writer({ autoClose: true });
const events = [];
file.on('close', () => events.push('close'));
const requests = [writer.write('a'), writer.writev(['b', 'c'])];
const end = writer.end();
for (const request of requests) {
  await assert.rejects(request, { code: 'EBADF', syscall: 'write' });
}
assert.equal(await end, 0);
assert.deepEqual(events, ['close']);
assert.equal(file.fd, -1);
console.log('done');
