'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const installed = require('node:module').createRequire(path.resolve(process.argv[2], '..', 'package.json'));
const cache = installed('file-entry-cache');

const root = path.resolve('project');
const files = ['a.js', 'nested/b.js', 'nested/c.js'];
fs.mkdirSync(path.join(root, 'nested'), { recursive: true });
function save(name, text, time) {
  const file = path.join(root, name);
  fs.writeFileSync(file, text);
  fs.utimesSync(file, time, time);
}

for (const file of files) save(file, 'one', 100000);
const open = () => cache.create('lint', './cache', {
  cwd: root, useCheckSum: false, useModifiedTime: true, restrictAccessToCwd: true,
});
let instance = open();
assert.deepEqual(instance.getUpdatedFiles(files), files);
const descriptor = instance.getFileDescriptor(files[1]);
assert.equal(descriptor.changed, true);
assert.equal(descriptor.meta.size, 3);
assert.equal(descriptor.meta.mtime, 100000000);
instance.reconcile();
assert.ok(fs.statSync('cache/lint').size > 0);
fs.copyFileSync('cache/lint', 'first-index');

instance = open();
assert.deepEqual(instance.getUpdatedFiles(files), []);
save(files[0], 'two', 100002);
save(files[1], 'longer', 100000);
fs.unlinkSync(path.join(root, files[2]));
assert.equal(instance.hasFileChanged(files[0]), true);
const changed = instance.analyzeFiles(files);
assert.deepEqual(changed.changedFiles, files.slice(0, 2));
assert.deepEqual(changed.notFoundFiles, [files[2]]);
assert.deepEqual(changed.notChangedFiles, []);
instance.reconcile();
fs.copyFileSync('cache/lint', 'updated-index');
instance = open();
assert.deepEqual(instance.getUpdatedFiles(files.slice(0, 2)), []);
instance.removeEntry(files[1]);
assert.deepEqual(instance.getUpdatedFiles(files.slice(0, 2)), [files[1]]);
instance.destroy();
assert.equal(fs.existsSync('cache/lint'), false);
console.log(JSON.stringify(changed));
console.log('done');
