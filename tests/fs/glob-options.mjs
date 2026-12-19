import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const root = path.resolve('workspace');
const cwd = pathToFileURL(root);
for (const rel of ['src/a.js', 'src/sub/b.js', 'src/generated/c.js',
                   'src/test/d.js', 'src/readme.md', 'lib/e.js', 'root.js']) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rel);
}
const normalize = files => files.map(file => path.isAbsolute(file) ? path.relative(root, file) : file);
const emit = (...data) => console.log(JSON.stringify(data));
for (const pattern of ['src/**/*.js', path.join(root, 'src/**/*.js'), '**/*.js', 'src/**']) {
  for (const exclude of [
    ['src/generated/**'], ['./src/generated/**'], [path.join(root, 'src/generated/**')],
    ['src/generated/../generated/**'], ['src/{generated,test}/**'], ['src/sub/b.js'],
    [path.join(root, 'src/sub/b.js')], ['**/generated/**'],
  ]) {
    const options = { cwd, exclude };
    const sync = normalize(fs.globSync(pattern, options));
    const async = [];
    for await (const file of fs.promises.glob(pattern, options)) async.push(file);
    emit(sync, normalize(async));
  }
}
for (const options of [
  { exclude: null }, { followSymlinks: null }, { maxDepth: null },
  { exclude: 'src' }, { exclude: ['src', 1] }, { followSymlinks: 1 }, { maxDepth: -1 },
]) {
  try { emit(fs.globSync('**/*.js', { cwd, ...options })); }
  catch (error) { emit(error.code, error.message); }
}
for (const pattern of [null, {}, true, 7, ['a', 8]]) {
  try { emit(fs.globSync(pattern, { cwd })); }
  catch (error) { emit(error.code, error.message); }
}
console.log('done');
