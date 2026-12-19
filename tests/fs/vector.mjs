import fs from 'node:fs';
import assert from 'node:assert/strict';
import { promisify } from 'node:util';

for (const mode of ['sync', 'callback', 'promise']) {
  const path = mode + '.bin';
  const handle = mode === 'promise' ? await fs.promises.open(path, 'w+') : undefined;
  const fd = handle?.fd ?? fs.openSync(path, 'w+');
  async function transfer(op, parts, position) {
    if (mode === 'sync') return fs[op + 'Sync'](fd, parts, position);
    const result = handle ? await handle[op](parts, position)
      : await promisify(fs[op])(fd, parts, position);
    assert.equal(result.buffers ?? result.buffer, parts);
    if (position === 0) {
      console.log(mode, op, Object.keys(result).join(','), Object.getPrototypeOf(result) === null);
    }
    return result[op === 'readv' ? 'bytesRead' : 'bytesWritten'];
  }
  try {
    // More than the usual POSIX IOV_MAX. A successful read may be short.
    const views = Array.from({ length: 1027 }, (_, i) => Buffer.from([i % 251]));
    const count = await transfer('writev', views, 0);
    const output = views.map(() => Buffer.from([255]));
    const taken = await transfer('readv', output, 0);
    const stored = Buffer.concat(output);
    assert.ok(stored.subarray(0, taken).equals(Buffer.concat(views).subarray(0, taken)));
    console.log(mode, count, taken, [...stored.subarray(-4)]);
    const memory = new ArrayBuffer(8);
    const blocks = [new Uint16Array(memory, 2, 1), new DataView(memory, 4, 3), Buffer.alloc(0)];
    const partial = await transfer('readv', blocks, count - 3);
    console.log(mode, partial, [...new Uint8Array(memory)].join(','));
    const overlap = Buffer.alloc(5);
    const shared = await transfer('readv', [overlap.subarray(1, 4), overlap.subarray(2)], 10);
    console.log(mode, shared, overlap.toString('hex'));
    for (const position of [null, 4n, undefined, 1.5, -2, '4']) {
      const byte = Buffer.alloc(1);
      const n = await transfer('readv', [byte], position);
      console.log(mode, n, byte[0]);
    }
    const zeros = [new Uint8Array(0), new DataView(new ArrayBuffer(0))];
    console.log(mode, 'zero', await transfer('readv', zeros, 0), await transfer('writev', zeros, 0));
    const emptyWrite = await transfer('writev', [], 0);
    console.log(mode, 'empty write', emptyWrite);
    try { console.log(mode, 'empty read', await transfer('readv', [], 0)); }
    catch (error) { console.log(mode, 'empty read', error.code, error.syscall); }
    for (const value of [null, ['file']]) {
      try { await transfer('readv', value, 0); }
      catch (error) { console.log(mode, error.code, error.message); }
    }
  } finally {
    if (handle) await handle.close();
    else fs.closeSync(fd);
  }
}
console.log('done');
