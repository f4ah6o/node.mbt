import fs from 'node:fs';
import { glob } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
for (const dir of ['a/x', 'b/y', '.h', 'z', '.d']) fs.mkdirSync(dir, { recursive: true });
for (const name of ['a/hello.js', 'a/x/y.js', 'b/hello.js', 'b/y/c.txt', 'z/simple',
                    'x.js', 'hello.txt', '.h/a.js', '.hidden']) fs.writeFileSync(name, 'x');
fs.symlinkSync('a', 'link');
for (const pattern of ['*', '**', '**/*', '*.js', '**/*.js', 'a/**/*.js', 'a/**',
                       'a/', './a/**', './**/*.js', '.*', './*', 'link/**/*.js', 'link/*',
                       '**/hello.js', 'nope', '', '.', './', './**', 'a/*/', 'a/../*.js']) {
  console.log(JSON.stringify([pattern, fs.globSync(pattern)]));
}
for (const pattern of ['a/{x,hello.js}', '{a,b}/**/*', ['a/**/*', 'a/*.js', '*.js']]) {
  console.log(JSON.stringify([pattern, fs.globSync(pattern).sort()]));
}
for (const opts of [{ cwd: 'a' }, { cwd: pathToFileURL(process.cwd() + '/a') },
                    { exclude: ['a/**'] }, { exclude: ['a'] }, { exclude: ['**/x'] },
                    { exclude: ['**/x/**'] }, { exclude: ['*.js'] }, { exclude: ['**/*.js'] },
                    { exclude: x => x.includes('a/') }, { followSymlinks: true },
                    { maxDepth: 0 }, { maxDepth: 1 }, { maxDepth: 2 }]) {
  const results = [];
  for await (const item of glob('**/*', opts)) results.push(item);
  console.log(JSON.stringify(results));
}
const entries = await promisify(fs.glob)('**/*.js', { withFileTypes: true });
// Each engine receives a different temporary cwd. Keep the absolute/relative
// distinction and every component below that directory.
console.log(JSON.stringify(entries.map(e => [e.name, e.parentPath.replace(process.cwd(), '[cwd]'), e.isFile()])));
console.log(JSON.stringify(fs.globSync(process.cwd() + '/a/**/*.js').map(p => p.slice(process.cwd().length))));
console.log('done');
