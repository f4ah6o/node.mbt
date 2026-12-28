'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { getEventListeners } = require('node:events');
const reason = { marker: 'cancel' };
const file = 'input';
fs.writeFileSync(file, 'before');

function check(error) {
  assert.ok(error instanceof Error);
  assert.equal(error.constructor.name, 'AbortError');
  assert.equal(error.name, 'AbortError');
  assert.equal(error.code, 'ABORT_ERR');
  assert.equal(error.cause, reason);
  assert.deepEqual(Object.keys(error), ['code', 'name']);
  assert.equal(Object.getOwnPropertyDescriptor(error, 'cause').enumerable, false);
  return true;
}

async function main() {
  const options = { signal: AbortSignal.abort(reason) };
  for (const method of ['readFile', 'writeFile', 'appendFile', 'stat', 'lstat']) {
    const data = method === 'writeFile' || method === 'appendFile' ? ['after'] : [];
    const order = [];
    fs[method](file, ...data, options, error => {
      check(error);
      order.push('callback');
    });
    order.push('returned');
    assert.deepEqual(order, ['callback', 'returned']);
    await assert.rejects(fs.promises[method](file, ...data, options), check);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), 'before');
  const fd = fs.openSync(file, 'r');
  try {
    // A borrowed callback descriptor returns the partial result without
    // taking ownership. An early abort leaves the first byte unread.
    let returned = false;
    await new Promise((resolve, reject) => {
      fs.readFile(fd, options, (error, data) => {
        if (error) return reject(error);
        assert.ok(returned);
        assert.equal(data.length, 0);
        resolve();
      });
      returned = true;
    });
    const first = Buffer.alloc(1);
    assert.equal(fs.readSync(fd, first, 0, 1, null), 1);
    assert.equal(first.toString(), 'b');
    for (const method of ['stat', 'lstat', 'fstat']) {
      const controller = new AbortController();
      const { signal } = controller;
      signal.addEventListener('abort', e => e.stopImmediatePropagation(), { once: true });
      let calls = 0;
      fs[method](method === 'fstat' ? fd : file, { signal }, error => {
        calls++;
        check(error);
      });
      controller.abort(reason);
      assert.equal(calls, 1);
      assert.equal(getEventListeners(signal, 'abort').length, 1);
      process.once('exit', () => {
        assert.equal(calls, 1);
        assert.equal(getEventListeners(signal, 'abort').length, 0);
      });
    }
  } finally {
    fs.closeSync(fd);
  }
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
