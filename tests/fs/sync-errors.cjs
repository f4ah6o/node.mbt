'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');

fs.writeFileSync('file', 'abc');
const closed = fs.openSync('file', 'r');
fs.closeSync(closed);

// The first frame identifies the public operation which reached the host.
// Locations and the rest of the loader stack are engine-specific.
for (const [name, ...args] of [
  ['readdirSync', 'missing'], ['fstatSync', closed],
  ['readFileSync', 'missing'], ['readFileSync', 'missing', 'utf8'],
  ['writeFileSync', 'missing/a', 'data'], ['appendFileSync', 'missing/a', 'x'],
  ['readFileSync', 'file/none', 'latin1'], ['openSync', 'missing'],
  ['statSync', 'missing'], ['lstatSync', 'missing'], ['realpathSync', 'missing'],
  ['copyFileSync', 'missing', 'to'], ['accessSync', 'missing'], ['mkdirSync', 'file/x'],
  ['readlinkSync', 'missing'], ['unlinkSync', 'missing'], ['rmSync', 'missing'],
  ['opendirSync', 'missing'], ['readSync', closed, Buffer.alloc(1)], ['writeSync', closed, 'x'],
  ['readvSync', closed, [Buffer.alloc(1)]], ['writevSync', closed, [Buffer.alloc(1)]]
]) {
  assert.throws(() => fs[name](...args), error => {
    const frame = error.stack.split('\n')[1].trim().split(' ')[1];
    console.log(name, error.code, error.syscall, frame);
    return true;
  });
}
const injected = Object.assign(new Error('user callback'), { errno: -2, syscall: 'read' });
const before = injected.stack;
const { readSync } = fs;
fs.readSync = () => { throw injected; };
try {
  assert.throws(() => fs.readFileSync('file'), err => err === injected);
} finally {
  fs.readSync = readSync;
}
assert.equal(injected.stack, before);
console.log('done');
