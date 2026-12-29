'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { isBuiltin } = require('node:module');

assert.equal(isBuiltin('node:vfs'), false);
assert.throws(() => require('node:vfs'), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' });
fs.mkdirSync('vfs');
fs.writeFileSync('vfs/ordinary', 'host');
assert.equal(fs.readFileSync('vfs/ordinary', 'utf8'), 'host');
console.log('done');
