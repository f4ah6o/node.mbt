'use strict';
// The Python driver exchanges two distinct localStorage files between
// processes. This script never accesses an existing user profile.
const assert = require('node:assert/strict');
const { existsSync, statSync } = require('node:fs');
const { Worker } = require('node:worker_threads');
const { once } = require('node:events');

const filename = 'storage.db';
const mode = process.argv[2];
const print = (...args) => console.log(JSON.stringify(args));
async function main() {
  if (mode === 'disabled') {
    print(typeof Storage, typeof localStorage, typeof sessionStorage, typeof QuotaExceededError);
    return;
  }
  if (mode === 'unconfigured') {
    process.on('warning', warning => print(warning.name, warning.message));
    print(typeof localStorage, typeof localStorage, Object.keys(globalThis).includes('localStorage'));
    return;
  }
  const { DatabaseSync } = require('node:sqlite');
  const s = localStorage;
  print(mode, typeof Storage, s instanceof Storage, s === localStorage, existsSync(filename));
  if (mode === 'lazy') {
    assert(!existsSync(filename));
    return;
  }
  switch (mode) {
    case 'write':
      s.a = '1';
      s['日本'] = '語';
      s.setItem('empty', '');
      s.setItem('nul\0', 'x\0y');
      s.setItem('surrogate', '\ud800');
      s.setItem('', 'empty key');
      s.setItem('length', 'hidden');
      break;
    case 'read':
      assert.equal(s.getItem('length'), 'hidden');
      assert.equal(s.getItem('nul\0'), 'x\0y');
      assert.equal(s.getItem('surrogate').charCodeAt(0), 0xd800);
      break;
    case 'change':
      s.a += '23';
      s.setItem('☃', 'snow');
      delete s.empty;
      s.removeItem('absent');
      break;
    case 'worker': {
      assert.equal(s.a, '123');
      const worker = new Worker(`
        const { parentPort } = require('node:worker_threads');
        const value = localStorage.a;
        localStorage.a = value + '4';
        parentPort.postMessage(value);
      `, { eval: true });
      const exited = once(worker, 'exit');
      const [message] = await once(worker, 'message');
      print(message, s.a, await exited);
      assert.equal(s.a, '1234');
      break;
    }
    case 'quota':
      assert.equal(s.a, '1234');
      s.clear();
      s.key1 = 'x'.repeat(5 * 1024 * 1024 - 4);
      try { s.key1 += '!'; }
      catch (error) {
        print(error.name, error.code, error.message, error instanceof QuotaExceededError);
      }
      assert.equal(s.key1.length, 5 * 1024 * 1024 - 4);
      s.key1 = 'short';
      s.key2 = 'ok';
      break;
    case 'clear':
      assert.equal(s.key2, 'ok');
      s.clear();
      break;
    case 'empty':
      assert.equal(s.length, 0);
      break;
    default:
      throw new Error('invalid storage test mode');
  }
  print(s.length, Object.keys(s), s.getItem('length'), s.getItem('surrogate')?.charCodeAt(0), s.getItem(''));
  print(s.key(-1), s.key(0), s.key(1), s.key(2), s.key(3), s.key(888), s.a, s['日本'], s['☃'], s['nul\0']);
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    print(statSync(filename).size > 0,
      db.prepare('SELECT max_size,total_size,schema_version FROM nodejs_webstorage_state').get());
    print(db.prepare('SELECT hex(key) AS k,hex(value) AS v FROM nodejs_webstorage ORDER BY key').all());
  } finally {
    db.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
