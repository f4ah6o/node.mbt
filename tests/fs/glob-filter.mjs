import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
const cwd = 'tree';
for (const name of ['a/leaf.js', 'a/nested/deep.js', 'skip/hidden.js', 'top.js', 'a/omit.js']) {
  const file = path.join(cwd, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x');
}
function label(item) {
  if (typeof item === 'string') return item.replace(process.cwd(), '[cwd]');
  return [item.name, item.parentPath.replace(process.cwd(), '[cwd]'), item.isDirectory(),
          item.isFile(), item.constructor.name, item instanceof fs.Dirent];
}
async function compare(cwd) {
  for (const withFileTypes of [true, false]) {
    for (const pattern of ['**/*.js', 'a/**', 'a/*.js', 'a/nested/deep.js', 'a/*/*.js']) {
      for (const mode of ['sync', 'callback', 'promise']) {
        const seen = [];
        const filter = item => {
          seen.push(label(item));
          const name = typeof item === 'string' ? item : item.name;
          return name === 'skip' || name === 'omit.js';
        };
        const options = { cwd, withFileTypes, exclude: mode === 'callback' ? async item => filter(item) : filter };
        const files = [];
        if (mode === 'sync') files.push(...fs.globSync(pattern, options));
        if (mode === 'callback') files.push(...await promisify(fs.glob)(pattern, options));
        if (mode === 'promise') {
          for await (const file of fs.promises.glob(pattern, options)) files.push(file);
        }
        console.log(JSON.stringify([pattern, mode, withFileTypes, files.map(label), seen]));
      }
    }
  }
}
await compare(cwd);
// Relative subpattern metadata may resolve differently from the search root.
fs.mkdirSync('a');
fs.writeFileSync('a/nested', 'other entry');
fs.mkdirSync('skip');
await compare(cwd);
process.chdir(cwd);
await compare('.');
console.log('done');
