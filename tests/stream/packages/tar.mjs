import { strict as assert } from 'node:assert';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import * as tar from 'tar';

const files = ['a.bin', '日本語.txt', 'empty'];
const data = [
  Buffer.from([0,1,2,127,128,254,255]),
  Buffer.from('分割されたテキスト\n'.repeat(130)),
  Buffer.alloc(0),
];
await mkdir('in');
await mkdir('out');
for (let i=0; i<files.length; i++) {
  await writeFile('in/' + files[i], data[i], { mode:0o600 });
}
await tar.create({ cwd:'in', file:'pack.tar', noMtime:true, portable:true, jobs:1 }, files);
const entries = [];
await tar.list({
  file:'pack.tar',
  onReadEntry(entry) { entries.push([entry.path,entry.type,entry.size]); },
});
assert.equal(entries.length, files.length);
await tar.extract({ file:'pack.tar', cwd:'out', strict:true });
for (let i=0; i<files.length; i++) assert.deepEqual(await readFile('out/' + files[i]), data[i]);
console.log(JSON.stringify(entries));
console.log('complete');
