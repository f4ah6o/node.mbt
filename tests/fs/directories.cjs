'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const print = value => console.log(JSON.stringify(value));
async function run() {
  print(fs.mkdirSync('./root/a/b/', { recursive: true }));
  print([await fsp.mkdir('./root/a/b', { recursive: true })]);
  await fsp.writeFile('root/a/b/file', 'hello');
  fs.copyFileSync('root/a/b/file', 'root/a/copy', fs.constants.COPYFILE_EXCL);
  await fsp.rename('root/a/copy', 'root/a/renamed');
  fs.linkSync('root/a/renamed', 'root/link');
  await fsp.symlink('a/b', 'root/alias');
  print([fs.lstatSync('root/alias').isSymbolicLink(), (await fsp.stat('root/alias')).isDirectory()]);
  print([fs.readlinkSync('root/alias'), (await fsp.realpath('root/alias')).endsWith('/root/a/b')]);
  const files = fs.readdirSync('root', {withFileTypes: true});
  print(files.map(d => [d.parentPath, d.name, d.isDirectory(), d.isFile(), d.isSymbolicLink()]));
  print((await fsp.readdir('root', {recursive:true, withFileTypes:true})).map(d => d.parentPath + '/' + d.name).sort());
  fs.utimesSync('root/a/renamed', 100000, new Date(200000000));
  const stats = await fsp.stat('root/link', {bigint:true});
  print([stats.size.toString(), stats.nlink.toString(), stats.mtime.getTime(), stats.mtimeNs.toString()]);
  await fsp.chmod('root/link', 0o600);
  print(fs.statSync('root/link').mode & 0o777);
  print([await fsp.stat('absent', { throwIfNoEntry: false })]);
  const dir = await fsp.mkdtemp('root/temp-');
  print([dir.startsWith('root/temp-'), dir.length, fs.statSync(dir).isDirectory()]);
  const tmp = fs.mkstempSync('root/tmp-');
  fs.writeFileSync(tmp.fd, 'a');
  fs.closeSync(tmp.fd);
  print([tmp.path.startsWith('root/tmp-'), fs.readFileSync(tmp.path, 'utf8')]);
  try { fs.rmSync('root'); } catch (error) { print([error.code, error.syscall]); }
  await fsp.writeFile('kept', 'keep');
  await fsp.symlink('../kept', 'root/keep-link');
  await fsp.rm('root', { recursive: true });
  await fsp.rm('root', { recursive: true, force: true });
  print([fs.existsSync('root'), fs.readFileSync('kept', 'utf8')]);
  console.log('done');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
