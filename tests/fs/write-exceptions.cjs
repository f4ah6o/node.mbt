'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
fs.writeFileSync('readonly', 'initial');
const fd = fs.openSync('readonly', 'r');
try {
  for (const key of ['errno', 'code', 'syscall']) {
    // A failed write creates a system error. If building that error itself
    // throws, the caller must receive the exception by identity.
    const expected = new Error(key);
    let seen, caught;
    Object.defineProperty(Object.prototype, key, {
      configurable: true,
      set(value) { seen = value; throw expected; }
    });
    try {
      fs.writeSync(fd, Buffer.from('x'));
    } catch (error) {
      caught = error;
    } finally {
      delete Object.prototype[key];
    }
    assert.equal(caught, expected);
    console.log(key, seen);
  }
} finally {
  fs.closeSync(fd);
}
console.log('done');
