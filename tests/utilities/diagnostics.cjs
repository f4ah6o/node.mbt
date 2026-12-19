'use strict';
const test = require('node:test');
const { tracingChannel } = require('node:diagnostics_channel');
const { AsyncLocalStorage } = require('node:async_hooks');
const assert = require('node:assert/strict');
const store = new AsyncLocalStorage();
const channel = tracingChannel('node.test');
channel.start.bindStore(store, data => data.name);
const seen = [];
for (const topic of ['start', 'end', 'error']) {
  channel[topic].subscribe(data => {
    seen.push([topic, data.name, data.nesting, data.type, data.file === __filename,
      data.error?.message, store.getStore(), test.getTestContext()?.name]);
  });
}
test.beforeEach(t => seen.push(['beforeEach', t.name, store.getStore()]));
test.afterEach(t => seen.push(['afterEach', t.name, store.getStore()]));
test('outer', async t => {
  t.after(() => seen.push(['after', t.name, store.getStore()]));
  await t.test('child', async () => {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(store.getStore(), 'child');
  });
  assert.equal(store.getStore(), 'outer');
});
test.suite('group', () => {
  assert.equal(store.getStore(), 'group');
  test('expected', { expectFailure: /sample/ }, () => { throw new Error('sample'); });
  test.skip('later');
});
process.on('exit', () => {
  assert.equal(seen.filter(([topic]) => topic === 'error').length, 1);
  console.log(JSON.stringify(seen));
});
