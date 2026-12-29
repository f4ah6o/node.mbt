// Flags: --experimental-vfs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { create, RealFSProvider } from 'node:vfs';

fs.mkdirSync('project');
fs.mkdirSync('project-2');
fs.writeFileSync('project-2/record', 'independent');
const provider = new RealFSProvider(pathToFileURL('project'));
const view = create(provider, { emitExperimentalWarning: false });
assert.equal(provider.rootPath, path.resolve('project'));
assert.throws(() => provider.statSync('../project-2/record'), { code: 'ENOENT' });
assert.throws(() => view.symlinkSync('../project-2/record', '/linked'), { code: 'EACCES' });
await assert.rejects(view.promises.symlink('/file', '/absolute'), { code: 'EACCES' });
fs.symlinkSync('../project-2/record', 'project/sibling');
assert.equal(view.readlinkSync('/sibling'), '../project-2/record');
await assert.rejects(view.promises.realpath('/sibling'), { code: 'EACCES' });

view.mkdirSync('/src', { recursive: true });
await view.promises.writeFile('/src/二.txt', 'first');
view.symlinkSync('src/二.txt', '/alias');
const mount = view.mount();
try {
  const alias = mount + '/alias';
  const actual = mount + '/src/二.txt';
  assert.equal(fs.realpathSync(alias), actual);
  assert.equal(fs.readFileSync(alias, 'utf8'), 'first');
  assert.equal((await promisify(view.readlink.bind(view))(alias, 'buffer')).toString(), 'src/二.txt');
  assert.equal(Buffer.from(await fs.promises.realpath(alias, 'hex'), 'hex').toString(), actual);
  await fs.promises.appendFile(alias, ' second');
  assert.equal(fs.readFileSync('project/src/二.txt', 'utf8'), 'first second');
  const events = [];
  const result = new Promise((resolve, reject) => {
    fs.readFile(actual, 'utf8', (err, data) => {
      if (err) return reject(err);
      events.push('read');
      resolve(data);
    });
    Promise.resolve().then(() => events.push('microtask'));
  });
  assert.equal(await result, 'first second');
  assert.deepEqual(events, ['microtask', 'read']);
  await fs.promises.copyFile(alias, mount + '/copy');
  await fs.promises.rename(mount + '/copy', mount + '/other');
  assert.equal(fs.readFileSync('project/other', 'utf8'), 'first second');
  await fs.promises.unlink(mount + '/other');
  assert.equal(fs.existsSync('project/other'), false);
} finally {
  view.unmount();
}
assert.equal(fs.readFileSync('project-2/record', 'utf8'), 'independent');
console.log('done');
