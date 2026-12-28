'use strict';

const assert = require('node:assert/strict');
const { MessageChannel, MessagePort } = require('node:worker_threads');

// An application can freeze the shared prototype before creating channels.
Object.freeze(EventTarget.prototype);
const { port1, port2 } = new MessageChannel();
const changes = [];
for (const key of ['ref', 'unref']) {
  port1[key] = function() {
    assert.equal(this, port1);
    changes.push([key, this.listenerCount('message'), this.hasRef()]);
    return MessagePort.prototype[key].call(this);
  };
}
// Listener registration starts native reception independently of a
// guest-defined start method.
port1.start = () => assert.fail('unexpected call to user start');
function first() {}
function second() {}
port1.on('message', first);
port1.on('message', second);
port1.off('message', first);
port1.off('message', second);
port1.onmessage = first;
port1.onmessage = second;
port1.onmessage = null;
assert.deepEqual(changes, [
  ['ref', 0, false], ['unref', 0, true],
  ['ref', 0, false], ['unref', 0, true],
  ['ref', 1, false], ['unref', 0, true],
]);
console.log(JSON.stringify(changes));
port1.close();
port2.close();

async function deliver(rawFirst) {
  const { port1: source, port2: sink } = new MessageChannel();
  const { port1: transferred, port2: peer } = new MessageChannel();
  const key = Symbol.for('nodejs.internal.kCurrentlyReceivingPorts');
  const calls = [];
  const done = Promise.withResolvers();
  function raw(value) {
    calls.push('raw');
    if (rawFirst) assert.equal(sink[key][0], value);
    else assert.equal(sink[key], undefined);
    done.resolve();
  }
  function web(event) {
    calls.push('web');
    assert.equal(sink[key], undefined);
    assert.equal(event.ports[0], event.data);
    event.data.close();
  }
  if (rawFirst) sink.on('message', raw);
  sink.addEventListener('message', web);
  if (!rawFirst) sink.on('message', raw);
  source.postMessage(transferred, [transferred]);
  await done.promise;
  assert.equal(sink[key], undefined);
  assert.deepEqual(calls, rawFirst ? ['raw', 'web'] : ['web', 'raw']);
  console.log(calls.join(','));
  source.close();
  sink.close();
  peer.close();
}

deliver(true).then(() => deliver(false)).catch(err => { console.error(err); process.exitCode = 1; });
