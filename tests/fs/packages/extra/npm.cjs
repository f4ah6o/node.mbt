'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const installed = require('node:module').createRequire(path.resolve(process.argv[2], '..', 'package.json'));
const { cp, moveFile, readdirScoped, withTempDir } = installed('@npmcli/fs');
const contents = installed('@npmcli/installed-package-contents');
const PackageJson = installed('@npmcli/package-json');

async function main() {
  const source = path.resolve('source');
  await fs.mkdir(path.join(source, 'lib'), { recursive: true });
  const manifest = await PackageJson.create(source, { data: {
    name: '@demo/library', version: '1.0.0', main: 'lib/main.js',
  } });
  await manifest.save();
  await fs.writeFile(path.join(source, 'lib/main.js'), 'module.exports = 123;\n');
  await fs.utimes(path.join(source, 'lib/main.js'), 100000, 100000);
  await fs.writeFile(path.join(source, 'ignored'), 'build only');
  const modules = path.resolve('project/node_modules');
  const target = path.join(modules, '@demo/library');
  const stage = path.resolve('temp');
  await withTempDir(stage, async folder => {
    const checkout = path.join(folder, 'copy');
    await cp(source, checkout, {
      recursive: true, preserveTimestamps: true,
      filter: async file => path.basename(file) !== 'ignored',
    });
    const next = await PackageJson.load(checkout);
    next.update({ version: '1.1.0', description: 'サンプル' });
    await next.save({ sort: true });
    await moveFile(checkout, target);
    assert.equal((await fs.stat(path.join(target, 'lib/main.js'))).mtimeMs, 100000000);
  }, { tmpPrefix: 'staging-' });
  await fs.mkdir(path.join(modules, 'another'));
  const names = await readdirScoped(modules);
  assert.deepEqual(names.sort(), ['@demo/library', 'another']);
  const top = (await contents({ path: target })).map(file => path.relative(target, file)).sort();
  assert.deepEqual(top, ['lib', 'package.json']);
  const files = (await contents({ path: target, depth: 2 })).map(file => path.relative(target, file)).sort();
  assert.deepEqual(files, ['lib/main.js', 'package.json']);
  const after = await PackageJson.load(target);
  assert.equal(after.content.version, '1.1.0');
  assert.equal(after.content.description, 'サンプル');
  const failure = new Error('cancel staging');
  await assert.rejects(withTempDir(stage, async folder => {
    await fs.writeFile(path.join(folder, 'temp'), 'discard');
    throw failure;
  }), error => error === failure);
  assert.deepEqual(await fs.readdir(stage), []);
  console.log(JSON.stringify([names, files, after.content]));
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
