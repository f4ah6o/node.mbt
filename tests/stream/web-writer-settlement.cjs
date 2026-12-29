'use strict';

const assert = require('node:assert/strict');
const { WritableStream } = require('node:stream/web');
const { setImmediate: turn } = require('node:timers/promises');

async function pendingWrite(fail) {
  const events = [];
  const failure = new Error('in flight');
  const stop = new Error('controller');
  const block = Promise.withResolvers();
  let controller;
  const sink = new WritableStream({
    start(value) { controller = value; },
    write(chunk) { events.push(chunk); return block.promise; },
  });
  const writer = sink.getWriter();
  function track(name, promise) {
    return promise.then(() => events.push(name), err => {
      assert.equal(err, name === 'first' ? failure : stop);
      events.push('!' + name);
    });
  }
  const tasks = [track('closed', writer.closed), track('first', writer.write('a')),
    track('second', writer.write('b')), track('ready', writer.ready)];
  await turn();
  controller.error(stop);
  await turn();
  assert.equal(writer.desiredSize, null);
  assert.deepEqual(events, ['a', '!ready']);
  if (fail) block.reject(failure);
  else block.resolve();
  await Promise.all(tasks);
  assert.deepEqual(events, ['a', '!ready', fail ? '!first' : 'first', '!second', '!closed']);
  console.log(events.join(' '));
}

async function success() {
  const writer = new WritableStream().getWriter();
  const events = [];
  const closed = writer.closed.then(() => events.push('closed'));
  const written = writer.write('a').then(() => events.push('written'));
  const ready = writer.ready.then(() => events.push('ready'));
  await Promise.all([written, ready]);
  const ending = writer.close().then(() => events.push('end'));
  await Promise.all([ending, closed]);
  assert.deepEqual(events, ['written', 'ready', 'end', 'closed']);
  console.log(events.join(' '));
}

let completed = false;
process.on('exit', () => assert.equal(completed, true));
(async () => {
  await pendingWrite(false);
  await pendingWrite(true);
  await success();
  completed = true;
})().catch(error => { console.error(error); process.exitCode = 1; });
