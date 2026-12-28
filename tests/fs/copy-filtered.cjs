'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { errno } = require('node:os').constants;

fs.mkdirSync('source');
fs.mkdirSync('target');
fs.writeFileSync('source/entry', 'original');
const seen = [];
const options = {
  recursive: true,
  filter(from, to) {
    seen.push([from, to]);
    return true;
  },
};
const copy = extra => fs.cpSync('source', 'target', { ...options, ...extra });
function failure(extra, code, syscall, file, dest) {
  seen.length = 0;
  assert.throws(() => copy(extra), error => {
    assert.equal(error.code, code);
    assert.equal(error.syscall, syscall);
    assert.equal(error.path, file);
    assert.equal(error.dest, dest);
    assert.equal(error.errno, syscall === 'unlink' ? errno[code] : -errno[code]);
    console.log(error.name, error.code, error.syscall, seen);
    return true;
  });
}

fs.mkdirSync('target/entry');
copy();
assert.equal(fs.readFileSync('target/entry', 'utf8'), 'original');
fs.unlinkSync('target/entry');
fs.linkSync('source/entry', 'target/entry');
copy();
assert.equal(fs.statSync('source/entry').nlink, 1);
fs.writeFileSync('target/entry', 'changed');
assert.equal(fs.readFileSync('source/entry', 'utf8'), 'original');
fs.unlinkSync('target/entry');
fs.mkdirSync('target/entry');
fs.writeFileSync('target/entry/item', 'sentinel');
failure({}, 'ENOTEMPTY', 'unlink', 'target/entry');
copy({ force: false });
assert.equal(fs.readFileSync('target/entry/item', 'utf8'), 'sentinel');
fs.renameSync('source/entry', 'original');
fs.symlinkSync('../original', 'source/entry');
failure({}, 'EEXIST', 'symlink', path.resolve('original'), 'target/entry');
failure({ dereference: true }, 'ENOTEMPTY', 'unlink', 'target/entry');
assert.equal(fs.readFileSync('target/entry/item', 'utf8'), 'sentinel');

fs.unlinkSync('source/entry');
fs.mkdirSync('source/entry');
fs.rmSync('target/entry', { recursive: true });
fs.writeFileSync('target/entry', 'keep');
copy();
fs.writeFileSync('source/entry/item', 'content');
failure({}, 'ENOTDIR', 'lstat', 'target/entry/item');
assert.deepEqual(seen.at(-1), ['source/entry/item', 'target/entry/item']);
failure({ dereference: true }, 'ENOTDIR', 'copyfile', 'source/entry/item', 'target/entry/item');
copy({ filter: from => !from.endsWith('/item') });
assert.equal(fs.readFileSync('target/entry', 'utf8'), 'keep');
console.log('done');
