'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { openSync, closeSync, writeSync, readSync, fsyncSync, writeFileSync } = fs;
const calls = [];
let fail;
const failure = new Error('injected transfer failure');
function record(name, ...args) {
  calls.push([name, ...args]);
  if (name === fail) throw failure;
}
function check(name, run) {
  calls.length = 0;
  let outcome;
  try { outcome = run()?.toString(); }
  catch (err) {
    if (err !== failure) throw err;
    outcome = 'failed';
  }
  console.log(JSON.stringify([name, calls, outcome]));
}
fs.openSync = (file, flag, mode) => {
  record('open', flag, mode);
  return openSync(file, flag, mode);
};
fs.closeSync = fd => {
  closeSync(fd);
  record('close');
};
fs.fsyncSync = fd => {
  record('flush');
  return fsyncSync(fd);
};
fs.writeSync = (fd, bytes, offset, length) => {
  record('write', bytes.constructor.name, offset, length);
  return writeSync(fd, bytes, offset, Math.min(length, 2));
};
fs.readSync = (fd, bytes, offset, length) => {
  record('read', bytes.constructor.name, offset, length);
  return readSync(fd, bytes, offset, Math.min(length, 2));
};
try {
  check('utf8', () => fs.writeFileSync('file', 'abc'));
  check('utf-8', () => fs.readFileSync('file', 'utf-8'));
  check('empty', () => fs.writeFileSync('file', new DataView(new ArrayBuffer(0))));
  const data = new Uint8Array([97, 98, 99, 100, 101]);
  check('view', () => fs.writeFileSync('file', new DataView(data.buffer), { flush: true }));
  const options = Object.freeze({ encoding: 'latin1', mode: '0600' });
  fs.writeFileSync = function(file, chunk, opts) {
    record('delegate', opts.flag);
    return writeFileSync(file, chunk, opts);
  };
  check('append', () => fs.appendFileSync('file', 'fg', options));
  fs.writeFileSync = writeFileSync;
  check('read', () => fs.readFileSync('file'));
  check('target', () => fs.readFileSync('file', { buffer: Buffer.alloc(10), encoding: 'utf8' }));
  const fd = openSync('file', 'r+');
  try {
    check('borrow', () => fs.readFileSync(fd));
    fail = 'write';
    check('borrow-failed', () => fs.writeFileSync(fd, Buffer.from('z')));
    assert.equal(fs.fstatSync(fd).size, 7);
  } finally {
    closeSync(fd);
  }
  fail = 'read';
  check('read-failed', () => fs.readFileSync('file'));
  fail = 'write';
  check('write-failed', () => fs.writeFileSync('file', 'abc', 'latin1'));
  fail = 'flush';
  check('flush-failed', () => fs.writeFileSync('file', 'abc', { flush: true }));
  fail = 'open';
  check('open-failed', () => fs.readFileSync('file'));
} finally {
  Object.assign(fs, { openSync, closeSync, writeSync, readSync, fsyncSync, writeFileSync });
}
console.log('done');
