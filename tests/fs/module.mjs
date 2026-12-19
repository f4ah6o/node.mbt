import fs, { promises } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const events = [];
process.nextTick(() => events.push('tick'));
Promise.resolve().then(() => events.push('promise'));
queueMicrotask(() => events.push('microtask'));
const path = join('.', 'data');
await writeFile(path, new Uint8Array([1, 255, 128, 0]));
const { readFile: readAgain } = await import('node:fs/promises');
console.log(JSON.stringify([events, fs.readFileSync(path).toString('hex'),
  (await readFile(path)).toString('hex'), await readAgain(path, 'hex'),
  (await promises.stat(path)).size]));
try { await readFile('missing'); } catch (err) {
  console.log(JSON.stringify([err.code, err.syscall, err.path]));
}
console.log('done');
