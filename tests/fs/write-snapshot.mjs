import assert from 'node:assert/strict';
import fs from 'node:fs';
import { crc32 } from 'node:zlib';

function callback(file, chunk) {
  return new Promise((resolve, reject) => {
    fs.writeFile(file, chunk, error => error ? reject(error) : resolve());
  });
}
for (const [mode, write] of [['callback', callback], ['promises', fs.promises.writeFile]]) {
  for (const kind of ['resize', 'transfer']) {
    const length = kind === 'resize' ? 65536 : 32768;
    const memory = kind === 'resize' ? new ArrayBuffer(length, { maxByteLength: length * 2 }) :
      new ArrayBuffer(length);
    const view = new Uint8Array(memory, 8, length - 16).fill(65);
    const expected = Buffer.from(view);
    const path = mode + '-' + kind;
    const pending = write(path, view);
    if (kind === 'resize') memory.resize(0);
    else memory.transfer(8);
    await pending;
    const result = fs.readFileSync(path);
    assert.deepEqual(result, expected);
    console.log(mode, kind, result.length, crc32(result));
  }
}
console.log('done');
