'use strict';

const assert = require('node:assert/strict');
const { inspect } = require('node:util');
const { BroadcastChannel, receiveMessageOnPort, Worker, parentPort } = require('node:worker_threads');

if (parentPort) {
  const channel = new BroadcastChannel('shared\0child');
  channel.onmessage = ({ data }) => {
    parentPort.postMessage([channel.name, data]);
    channel.close();
  };
  parentPort.postMessage('ready');
} else {
  // The public name retains every code unit. Routing uses a UTF-8 C string.
  for (const names of [
    ['α', 'α\0first', 'α\0second', 'αx'],
    ['', '\0', '\0suffix', 'other'],
    ['\ud800', '\udc00', '\ufffd', '\ud800\udc00'],
  ]) {
    const channels = names.map(name => new BroadcastChannel(name));
    try {
      assert.deepEqual(channels.map(c => c.name), names);
      for (const [i, sender] of channels.entries()) {
        sender.postMessage({ i });
        for (const [j, receiver] of channels.entries()) {
          const expected = i !== j && i < 3 && j < 3 ? { message: { i } } : undefined;
          assert.deepEqual(receiveMessageOnPort(receiver), expected);
          assert.equal(receiveMessageOnPort(receiver), undefined);
        }
      }
      console.log(JSON.stringify(names));
    } finally {
      for (const channel of channels) channel.close();
    }
  }

  const channel = new BroadcastChannel({
    [Symbol.toPrimitive](hint) {
      assert.equal(hint, 'string');
      return 'shared\0parent';
    },
  });
  for (const options of [{ depth: -1 }, { depth: 0 }, { sorted: true }, { compact: false }])
    console.log(inspect(channel, options));
  assert.throws(() => channel[inspect.custom].call({}), { code: 'ERR_INVALID_THIS' });
  assert.throws(() => new BroadcastChannel(Symbol()), TypeError);
  const worker = new Worker(__filename);
  worker.on('message', message => {
    if (message === 'ready') return channel.postMessage(42);
    assert.deepEqual(message, ['shared\0child', 42]);
    channel.close();
    console.log(JSON.stringify(message), inspect(channel));
  });
}
