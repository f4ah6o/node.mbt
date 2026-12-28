'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { errno } = require('node:os').constants;
const path = require('node:path');

function failure(source, destination, options, code, file, syscall) {
  assert.throws(() => fs.cpSync(source, destination, options), error => {
    assert.equal(error.code, code);
    assert.equal(error.path, file);
    assert.equal(error.syscall, syscall);
    if (syscall) assert.equal(error.errno, syscall === 'stat' ? -errno[code] : errno[code]);
    console.log(error.name, error.message, Object.keys(error).join(','));
    return true;
  });
}

fs.writeFileSync('data', 'source');
fs.writeFileSync('old', 'destination');
fs.symlinkSync('data', 'input-link');
fs.symlinkSync('missing', 'dangling');
const recursive = { recursive: true };
const follow = { recursive: true, dereference: true };
for (const name of ['input-link', 'dangling']) {
  failure(name, 'new', { dereference: true }, 'ERR_FS_EISDIR');
  failure(name, 'old', follow, 'ERR_FS_CP_DIR_TO_NON_DIR');
}
assert.equal(fs.readFileSync('old', 'utf8'), 'destination');
assert.equal(fs.existsSync('new'), false);
failure('dangling', 'new', follow, 'ENOENT', 'dangling', 'stat');
fs.mkdirSync('folder');
fs.writeFileSync('folder/item', 'retained');
failure('input-link', 'folder', follow, 'ENOTEMPTY', 'folder', 'unlink');
assert.equal(fs.readFileSync('folder/item', 'utf8'), 'retained');
fs.mkdirSync('empty');
fs.cpSync('input-link', 'empty', follow);
assert.equal(fs.readFileSync('empty', 'utf8'), 'source');

fs.mkdirSync('src');
fs.mkdirSync('dst');
fs.writeFileSync('src/entry', 'contents');
fs.symlinkSync('../folder', 'dst/entry');
failure('src', 'dst', recursive, 'EINVAL', 'dst', 'cp');
assert.equal(fs.readlinkSync('dst/entry'), '../folder');
fs.unlinkSync('dst/entry');
fs.linkSync('src/entry', 'dst/entry');
failure('src', 'dst', recursive, 'ERR_FS_CP_EEXIST');
assert.equal(fs.statSync('src/entry').nlink, 2);
fs.unlinkSync('src/entry');
fs.mkdirSync('src/entry');
failure('src', 'dst', recursive, 'EEXIST', 'dst/entry', 'cp');
assert.equal(fs.readFileSync('dst/entry', 'utf8'), 'contents');
fs.rmdirSync('src/entry');
fs.symlinkSync('../data', 'src/entry');
failure('src', 'dst', recursive, 'EEXIST', 'dst/entry', 'cp');
fs.unlinkSync('dst/entry');
fs.symlinkSync('../old', 'dst/entry');
failure('src', 'dst', { recursive: true, verbatimSymlinks: true }, 'EEXIST', 'dst', 'cp');
assert.equal(fs.readlinkSync('dst/entry'), '../old');
fs.unlinkSync('dst/entry');
fs.symlinkSync('../missing', 'dst/entry');
failure('src', 'dst', recursive, 'EEXIST', 'dst', 'cp');
assert.equal(fs.readlinkSync('dst/entry'), '../missing');
fs.unlinkSync('src/entry');
fs.unlinkSync('dst/entry');
fs.symlinkSync('../missing', 'src/entry');
fs.symlinkSync('../old', 'dst/entry');
fs.cpSync('src', 'dst', recursive);
assert.equal(fs.readlinkSync('dst/entry'), path.resolve('missing'));
fs.unlinkSync('dst/entry');
assert.equal(fs.readFileSync('old', 'utf8'), 'destination');
assert.equal(fs.readFileSync('data', 'utf8'), 'source');
console.log('done');
