import * as vfs from 'node:vfs';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

// Copy installed package files verbatim. Never follow symlinks or copy
// arbitrary files from the host into the volume.
const [backend, mode, ...args] = process.argv.slice(2);
const options = { emitExperimentalWarning: false };
function createVolume() {
  if (backend === 'memory') return vfs.create(options);
  if (backend !== 'real') throw new Error('Unexpected backend');
  fs.mkdirSync('worktree');
  return vfs.create(new vfs.RealFSProvider('worktree'), options);
}
const volume = createVolume();
function copy(source, dest) {
  volume.mkdirSync(dest, { recursive: true });
  for (const item of fs.readdirSync(source, { withFileTypes: true })) {
    const filename = path.join(source, item.name),
      target = path.join(dest, item.name);
    if (item.isDirectory()) copy(filename, target);
    else if (item.isFile()) volume.writeFileSync(target, fs.readFileSync(filename));
    else throw new Error('Unexpected non-regular package entry');
  }
}
const packages = mode === 'mixed' ? ['acorn', 'commander', 'yaml'] : [mode];
for (const name of packages) {
  if (!['acorn', 'commander', 'yaml'].includes(name)) throw new Error('Unexpected package');
  copy(path.join('node_modules', name), '/node_modules/' + name);
}
if (mode === 'mixed') {
  volume.writeFileSync(
    '/task.mjs',
    `
    import {parse} from 'acorn';
    import {Command} from 'commander';
    import {parse as parseYaml} from 'yaml';
    import {createRequire} from 'node:module';
    const require = createRequire(import.meta.url);
    const local = new Command().option('-v, --value <value>').parse(process.argv);
    const data = parseYaml('rows: [7, 5, 11]');
    const ast = parse(local.opts().value, {ecmaVersion:'latest'});
    const code = require('acorn').parse('20 + 22',{ecmaVersion:'latest'});
    console.log(JSON.stringify([
      ['acorn','commander','yaml'].every(id=>import.meta.resolve(id).startsWith(new URL('./node_modules/',import.meta.url).href)),
      ast.body[0].expression.type, data.rows.reduce((a,b)=>a+b,0), code.body[0].expression.operator
    ]));
  `
  );
}
const root = volume.mount();
const entry = path.join(
  root,
  mode === 'mixed'
    ? 'task.mjs'
    : mode === 'yaml'
      ? 'node_modules/yaml/bin.mjs'
      : 'node_modules/acorn/bin/acorn'
);
process.argv = [process.execPath, entry, ...args];
if (mode === 'acorn') createRequire(import.meta.url)(entry);
else await import(pathToFileURL(entry).href);
