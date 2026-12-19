import { strict as assert } from 'node:assert';
import { writeFile, readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { ReadStream, WriteStream } from '@isaacs/fs-minipass';
import { Gzip, Gunzip } from 'minizlib';

const input = Buffer.concat([Buffer.from([0,254,255]),Buffer.from('aあbいcう'.repeat(300))]);
await writeFile('in.bin',input);
const file = new ReadStream('in.bin', { readSize:31 });
const compressed = new Gzip({ portable:true });
const restored = new Gunzip();
const output = new WriteStream('out.bin');
const closed = once(output,'close');
file.pipe(compressed).pipe(restored).pipe(output);
await closed;
const actual = await readFile('out.bin');
assert.deepEqual(actual, input);
console.log(JSON.stringify([actual.length, actual.subarray(0,6).toString('hex')]));
console.log('complete');
