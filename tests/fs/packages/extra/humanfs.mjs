import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// @humanfs/node publishes only an import condition.
const root = path.resolve(process.argv[2], '@humanfs/node');
const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
const { hfs } = await import(pathToFileURL(path.join(root, pkg.exports.import.default)).href);
const config = pathToFileURL('src/config/options.json');
await hfs.write(config, '{"name":"file-λ","enabled":true}');
await hfs.append(config, '\n');
await hfs.write('src/assets/data.bin', new Uint8Array([0, 1, 2, 255]));
await hfs.write('src/skip/ignored', 'unused');
assert.equal(await hfs.isFile(config), true);
assert.equal(await hfs.isDirectory('src/assets'), true);
assert.equal(await hfs.isFile('src/gone'), false);
assert.equal(await hfs.text('src/gone'), undefined);
assert.equal(await hfs.size('src/assets/data.bin'), 4);
assert.equal((await hfs.lastModified(config)) instanceof Date, true);
assert.deepEqual(await hfs.json(config), { name: 'file-λ', enabled: true });
const walked = [];
for await (const entry of hfs.walk('src', {
  directoryFilter: async ({ name }) => name !== 'skip',
  entryFilter: ({ isFile }) => isFile,
})) walked.push([entry.path, entry.depth]);
walked.sort();
assert.deepEqual(walked, [['assets/data.bin', 2], ['config/options.json', 2]]);
await hfs.copyAll('src', 'copy');
await hfs.move('copy/assets/data.bin', 'copy/assets/moved.bin');
const data = await hfs.bytes('copy/assets/moved.bin');
assert.deepEqual([...data], [0, 1, 2, 255]);
assert.equal(await hfs.deleteAll('copy/skip'), true);
assert.equal(await hfs.delete('copy/missing'), false);
await hfs.moveAll('copy', 'final');
assert.equal(await hfs.isDirectory('copy'), false);
assert.equal(await hfs.isFile('final/assets/moved.bin'), true);
console.log(JSON.stringify([walked, await hfs.json('final/config/options.json'), [...data]]));
console.log('done');
