'use strict';

const assert = require('node:assert/strict');
const { executionAsyncResource } = require('node:async_hooks');
const { once } = require('node:events');
const { setImmediate: turn } = require('node:timers/promises');
const vm = require('node:vm');
const { MessageChannel, moveMessagePortToContext } = require('node:worker_threads');

async function run() {
  const { port1: original, port2: peer } = new MessageChannel();
  const calls = [];
  let first, second;
  function active(...expected) {
    const all = [original, peer, first, second];
    const owners = process._getActiveHandles().filter(handle => all.includes(handle));
    assert.equal(owners.length, expected.length);
    expected.forEach((port, index) => assert.equal(owners[index], port));
    assert.equal(process.getActiveResourcesInfo().filter(type => type === 'MessagePort').length,
                 expected.length);
  }
  function closed() {
    assert.equal(this, first);
    assert.equal(executionAsyncResource(), this);
    assert.equal(arguments.length, 0);
    assert.equal(this.hasRef(), false);
    calls.push('first');
    queueMicrotask(() => calls.push(this.hasRef()));
  }
  try {
    original.on('message', () => assert.fail('message delivered to old wrapper'));
    original.on('close', event => {
      assert.equal(event.target, original);
      assert.equal(executionAsyncResource(), original);
      assert.equal(original.hasRef(), false);
      calls.push('original');
    });
    peer.ref();
    first = moveMessagePortToContext(original, vm.createContext({}));
    active(original, peer, first);
    original.unref();
    first.unref();
    active(peer);
    original.ref();
    first.ref();
    first.onclose = () => assert.fail('raw handles have no close event');
    second = moveMessagePortToContext(first, vm.createContext({}));
    active(original, peer, first, second);
    original.close(() => calls.push('callback'));
    first.close(closed);
    const key = Object.getOwnPropertySymbols(first).find(s => s.description === 'handle_onclose');
    assert.equal(first[key], closed);
    first.close(() => assert.fail('duplicate callback'));
    assert.deepEqual(calls, []);
    await turn();
    await turn();
    active(peer, second);
    assert.equal(first.hasRef(), undefined);
    assert.equal(first[key], closed);
    assert.deepEqual(calls, ['first', false, 'original', 'callback']);
    const received = once(peer, 'message');
    second.postMessage({ sent: 42 });
    assert.deepEqual(await received, [{ sent: 42 }]);
    second.onclose = () => assert.fail('unexpected close event');
    Object.freeze(second);
    second.close(() => assert.fail('callback installed on frozen handle'));
    second.close(() => assert.fail('callback added after close'));
    peer.close();
    await turn();
    await turn();
    active();
    assert.equal(second.hasRef(), undefined);
    console.log('closed', JSON.stringify(calls));
  } finally {
    original.close();
    first?.close();
    second?.close();
    peer.close();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
