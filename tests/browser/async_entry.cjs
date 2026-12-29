'use strict';
// Exercise the built browser host in a fresh JavaScript realm. No DOM, network
// or host filesystem is available to the synthetic CommonJS entry.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const bundle = readFileSync(join(__dirname, '../../build/node-mbt.browser.js'), 'utf8');

function host() {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const realm = vm.createContext({
    URL, URLSearchParams, TextEncoder, TextDecoder, Blob, File, structuredClone,
    atob, btoa, queueMicrotask, setTimeout, clearTimeout, gate,
  });
  vm.runInContext(bundle, realm);
  return { realm, release };
}

test('a pending entry owns its globals until its exported promise resolves', async () => {
  const { realm, release } = host();
  const options = {
    entry: '/entry.cjs',
    files: { '/entry.cjs': `
      console.log('start');
      module.exports = gate.then(() => {
        if (typeof process === 'undefined') return;
        console.log(process.platform);
        process.exitCode = 12;
      });
    ` },
  };
  const pending = realm.NodeMbt.runAsync(options);
  await new Promise(resolve => setImmediate(resolve));
  try {
    assert.equal(realm.process?.platform, 'browser');
    assert.throws(() => realm.NodeMbt.run(options), { code: 'ERR_INVALID_STATE' });
  } finally {
    release();
  }
  const result = await pending;
  assert.equal(result.stdout, 'start\nbrowser\n');
  assert.equal(result.stderr, '');
  assert.equal(result.exit, 12);
  assert.equal(realm.process, undefined);
  assert.equal(realm.Buffer, undefined);
});

test('a rejected entry fails the run and releases the realm', async () => {
  const { realm, release } = host();
  const pending = realm.NodeMbt.runAsync({
    entry: '/first.cjs',
    files: { '/first.cjs': "module.exports = gate.then(() => { throw new Error('failed'); });" },
  });
  release();
  const result = await pending;
  assert.equal(result.exit, 1);
  assert.match(result.stderr, /Error: failed/);
  assert.equal(realm.process, undefined);
  const next = realm.NodeMbt.run({ entry: '/next.cjs', files: { '/next.cjs': "console.log('next');" } });
  assert.equal(next.stdout, 'next\n');
  assert.equal(next.exit, 0);
});
