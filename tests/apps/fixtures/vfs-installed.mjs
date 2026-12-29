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
  if (backend === 'memory' || backend === 'archive') return vfs.create(options);
  if (backend !== 'real') throw new Error('Unexpected backend');
  fs.mkdirSync('worktree');
  return vfs.create(new vfs.RealFSProvider('worktree'), options);
}
let volume = createVolume();
const members = [];
const zip = backend === 'archive' ? createRequire(import.meta.url)('node:zlib') : null;
function writeFile(file, bytes) {
  if (backend !== 'archive') return volume.writeFileSync(file, bytes);
  members.push(zip.ZipEntry.createSync(file.slice(1), Buffer.from(bytes), {
    method: 'store',
    modified: new Date('2024-06-01T12:00:00Z')
  }));
}
function copy(source, dest) {
  if (backend !== 'archive') volume.mkdirSync(dest, { recursive: true });
  for (const item of fs.readdirSync(source, { withFileTypes: true })) {
    const filename = path.join(source, item.name),
      target = path.join(dest, item.name);
    if (item.isDirectory()) copy(filename, target);
    else if (item.isFile()) writeFile(target, fs.readFileSync(filename));
    else throw new Error('Unexpected non-regular package entry');
  }
}
const packages = mode === 'mixed' ? ['acorn', 'commander', 'yaml'] : [mode];
for (const name of packages) {
  if (!['acorn', 'commander', 'yaml'].includes(name)) throw new Error('Unexpected package');
  copy(path.join('node_modules', name), '/node_modules/' + name);
}
if (mode === 'mixed') {
  writeFile(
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
if (backend === 'archive') {
  // Both mounts are virtual. The inner provider reads individual members
  // by position through the outer provider's descriptor.
  const storage = volume;
  storage.writeFileSync('/application.zip', Buffer.concat([...zip.createZipArchiveSync(members)]));
  const archive = zip.ZipFile.openSync(storage.mount() + '/application.zip');
  volume = vfs.create(new vfs.ZipProvider(archive), options);
  process.once('exit', () => {
    volume.unmount();
    archive.closeSync();
    storage.unmount();
  });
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
