import assert from 'node:assert/strict';
import fs from 'node:fs';
import { open, writeFile } from 'node:fs/promises';

await writeFile('sample', Buffer.from('abcd'));
const handle = await open('sample', 'r');
const fd = handle.fd;
const bytes = Buffer.alloc(4);
const maximum = (1n << 63n) - 1n;
function callback(position, length) {
  return new Promise((resolve, reject) => {
    fs.read(fd, bytes, 0, length, position, (error, count) => error ? reject(error) : resolve(count));
  });
}
async function check(position, length, expected) {
  const attempts = [
    () => fs.readSync(fd, bytes, 0, length, position),
    () => callback(position, length),
    async () => (await handle.read(bytes, { length, position })).bytesRead,
  ];
  for (const fn of attempts) {
    let value;
    try { value = await fn(); }
    catch (err) { value = err.code; }
    assert.equal(value, expected);
  }
  console.log('position', String(position), length, expected);
}
try {
  await check(0n, 4, 4);
  await check(1, 4, 3);
  await check(9n, 4, 0);
  await check(maximum - 3n, 4, 'ERR_OUT_OF_RANGE');
  await check(maximum, 1, 'ERR_OUT_OF_RANGE');
  await check(maximum + 1n, 0, 'ERR_OUT_OF_RANGE');
  await check(-2n, 0, 'ERR_OUT_OF_RANGE');
  await check(Number.MAX_SAFE_INTEGER + 1, 1, 'ERR_OUT_OF_RANGE');
  await check(0.125, 1, 'ERR_OUT_OF_RANGE');
  await check('bad', 0, 'ERR_INVALID_ARG_TYPE');
  for (const position of [-2n, maximum, Number.MAX_SAFE_INTEGER + 1]) {
    try { fs.readSync(fd, bytes, 0, 4, position); }
    catch (err) { console.log('range', err.name, err.code, err.message); }
  }
} finally { await handle.close(); }
console.log('done');
