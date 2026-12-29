'use strict';
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

async function values(asynchronous) {
  const events = [];
  const value = Promise.resolve(42);
  let sent = false;
  const source = {
    [asynchronous ? Symbol.asyncIterator : Symbol.iterator]() { return this; },
    next() {
      const result = { value, done: sent };
      sent = true;
      return asynchronous ? Promise.resolve(result) : result;
    },
    return() {
      events.push('return');
      return { value: { then(resolve) { events.push('settled'); resolve(); } }, done: true };
    },
  };
  const stream = Readable.from(source, {
    destroy(error, done) { events.push('destroy'); done(error); },
  });
  stream.on('data', chunk => {
    assert.equal(chunk, asynchronous ? value : 42);
    events.push('data');
  });
  stream.on('end', () => events.push('end'));
  await new Promise(resolve => stream.on('close', resolve));
  assert.deepEqual(events, ['data', 'end', 'destroy', 'return', 'settled']);
  console.log('values', asynchronous, events.join(','));
}

async function cleanup(mode) {
  const events = [];
  const first = new Error('original');
  const second = new Error('cleanup');
  const source = {
    [Symbol.iterator]() { return this; },
    next() { assert.fail('cancelled before reading'); },
    throw(error) {
      assert.equal(error, first);
      events.push('throw');
      if (mode === 'reject') throw second;
      return {
        value: Promise.resolve().then(() => events.push('throw settled')),
        done: mode === 'handled',
      };
    },
    return() {
      events.push('return');
      return { done: true, value: Promise.resolve().then(() => events.push('return settled')) };
    },
  };
  const stream = Readable.from(source, {
    destroy(error, done) { events.push('destroy'); done(error); },
  });
  const closed = new Promise(resolve => stream.on('close', resolve));
  stream.on('error', error => {
    if (mode === 'reject') {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [second, first]);
    } else assert.equal(error, first);
    events.push('error');
  });
  stream.destroy(first);
  await closed;
  const expected = ['destroy', 'throw'];
  if (mode !== 'reject') expected.push('throw settled');
  if (mode === 'continue') expected.push('return', 'return settled');
  assert.deepEqual(events, [...expected, 'error']);
  console.log('destroy', mode, events.join(','));
}

async function web() {
  const iterator = {
    [Symbol.iterator]() { return this; },
    next() { return { value: Promise.resolve('read') }; },
  };
  const reader = ReadableStream.from(iterator).getReader();
  iterator.next = () => assert.fail('next was already captured');
  assert.deepEqual(await reader.read(), { value: 'read', done: false });
  let closed = false;
  iterator.return = function(reason) {
    assert.equal(this, iterator);
    assert.equal(reason, 'stop');
    closed = true;
    return { done: true };
  };
  await reader.cancel('stop');
  assert.equal(closed, true);
  const bad = { [Symbol.asyncIterator]() { return this; }, next() { return 1; }, return() { return null; } };
  const invalid = { name: 'TypeError', code: 'ERR_INVALID_STATE' };
  await assert.rejects(ReadableStream.from(bad).getReader().read(), invalid);
  await assert.rejects(ReadableStream.from(bad).cancel(), invalid);
}

async function main() {
  await values(false);
  await values(true);
  for (const mode of ['continue', 'handled', 'reject']) await cleanup(mode);
  await web();
  const input = new Readable({ read() {} });
  const events = [];
  input.push(null);
  input.on('readable', () => events.push('readable'));
  input.on('end', () => events.push('end'));
  input.on('close', () => events.push('close'));
  process.nextTick(() => events.push('tick'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['readable', 'tick', 'end', 'close']);
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
