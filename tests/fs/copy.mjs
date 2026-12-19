import fs from 'node:fs';
import { cp } from 'fs/promises';
import { promisify } from 'util';
import { pathToFileURL } from 'url';
const source = 'src';
const folder = source + '/nested';
fs.mkdirSync(folder, { recursive: true });
fs.writeFileSync(folder + '/a', 'old data');
fs.writeFileSync(source + '/skip', 'x');
fs.utimesSync(folder + '/a', 1600000000, 1600000000);
fs.symlinkSync('nested/a', source + '/link');
const decisions = [];
await cp(pathToFileURL(process.cwd() + '/src'), 'out/tree', {
  filter: async name => {
    await new Promise(resolve => setImmediate(resolve));
    decisions.push(name.slice(process.cwd().length + 1));
    return !name.endsWith('/skip');
  },
  recursive: true, preserveTimestamps: true, verbatimSymlinks: true,
});
console.log(JSON.stringify(decisions.sort()), fs.readlinkSync('out/tree/link'));
console.log(fs.statSync('out/tree/nested/a').mtimeMs, fs.readFileSync('out/tree/link', 'utf8'));
fs.writeFileSync(folder + '/a', 'new data');
fs.cpSync(source, 'copy', { recursive: true, dereference: true });
console.log(fs.lstatSync('copy/link').isFile(), fs.readFileSync('copy/link', 'utf8'));
await promisify(fs.cp)(folder + '/a', 'out/tree/nested/a', { force: false });
console.log(fs.readFileSync('out/tree/nested/a', 'utf8'));
fs.cpSync(folder + '/a', 'out/tree/nested/a');
console.log(fs.readFileSync('out/tree/nested/a', 'utf8'));
for (const [from, to, options] of [
  ['src', 'new'], ['src', 'src/child', { recursive: true }],
  ['src/skip', 'src/skip'], ['src', 'src/skip', { recursive: true }],
  ['src/skip', 'copy'], ['src/skip', 'copy/skip', { force: false, errorOnExist: true }],
  ['src', 'new', { dereference: true, verbatimSymlinks: true }],
]) {
  try { fs.cpSync(from, to, options); } catch (e) { console.log('sync', e.name, e.code); }
  try { await cp(from, to, options); } catch (e) { console.log('promise', e.name, e.code); }
}
console.log('done');
