'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { types } = require('node:util');

async function run() {
  fs.writeFileSync('input', 'hello');
  for (const key of ['constants', 'promises', 'ReadStream', 'WriteStream',
    'FileReadStream', 'FileWriteStream', 'Utf8Stream']) {
    const d = Object.getOwnPropertyDescriptor(fs, key);
    console.log(key, d.configurable, d.enumerable, d.writable, typeof d.get, typeof d.set);
  }

  // Legacy names are independently assignable. Only the current constructor
  // should be used by the public factory.
  for (const key of ['ReadStream', 'WriteStream']) {
    const alias = 'File' + key;
    const initial = fs[key];
    class Replacement {
      constructor(path, options) { this.path = path; this.options = options; }
    }
    try {
      const opts = { flags: key === 'ReadStream' ? 'r' : 'a' };
      fs[key] = Replacement;
      assert.equal(fs[alias], initial);
      const stream = fs['create' + key]('input', opts);
      assert.ok(stream instanceof Replacement);
      assert.equal(stream.path, 'input');
      assert.equal(stream.options, opts);
      fs[key] = initial;
      fs[alias] = Replacement;
      assert.equal(fs[key], initial);
    } finally { fs[key] = fs[alias] = initial; }
  }
  for (const [key, target] of [['readFileSync', 'input'], ['existsSync', 'input'],
    ['statSync', 'input'], ['readdirSync', '.'], ['realpathSync', 'input'], ['accessSync', 'input']]) {
    const value = new fs[key](target);
    console.log(key, value.constructor.name, value instanceof fs[key]);
  }

  for (const key of ['access', 'stat', 'lstat', 'readdir', 'opendir', 'realpath', 'readFile']) {
    const saved = fs[key];
    fs[key] = () => { throw new Error('unexpected callback dispatch'); };
    try {
      const result = await fsp[key](key === 'opendir' || key === 'readdir' ? '.' : 'input');
      if (key === 'opendir') await result.close();
      console.log(key, types.isAsyncFunction(fsp[key]));
    } finally { fs[key] = saved; }
  }
  for (const key of ['access', 'mkdir', 'stat', 'lstat', 'readdir', 'opendir',
    'rm', 'rmdir', 'realpath', 'readFile', 'writeFile', 'cp']) {
    const events = [];
    const rejected = fsp[key](null).catch(error => events.push(error.code));
    Promise.resolve().then(() => events.push(1)).then(() => events.push(2));
    await rejected;
    events.push('after');
    await Promise.resolve();
    console.log(key, events.join(','));
  }
  console.log('done');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
