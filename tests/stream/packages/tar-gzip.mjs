import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { Readable } from 'node:stream';

// Also exercise the package's CommonJS entry point, piping a compressed
// archive into an extractor instead of using the file-oriented API.
const tar = createRequire(import.meta.url)('tar');
const payload = Buffer.alloc(212345);
for (let i=0; i<payload.length; i++) payload[i] = (i * 7 + (i >>> 9)) & 255;
await mkdir('src');
await mkdir('dest');
await writeFile('src/binary.dat', payload, { mode:0o600 });
const archive = tar.create({
  cwd:'src', portable:true, noMtime:true, gzip:{ level:6 }, jobs:1, maxReadSize:4096,
}, ['binary.dat']);
const compressed = Buffer.concat(await Array.fromAsync(archive));
await writeFile('bundle.tgz', compressed);
const extractor = tar.extract({ cwd:'dest', strict:true });
const closed = once(extractor, 'close');
function* parts() {
  for (let i=0; i<compressed.length; i+=37) yield compressed.subarray(i,i+37);
}
Readable.from(parts(),{ objectMode:false }).pipe(extractor);
await closed;
const restored = await readFile('dest/binary.dat');
assert.deepEqual(restored, payload);
console.log(JSON.stringify([compressed.length,restored.length]));
console.log('complete');
