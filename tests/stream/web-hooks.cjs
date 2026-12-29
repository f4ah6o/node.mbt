'use strict';

const assert = require('node:assert/strict');
const { inspect } = require('node:util');
const {
  ReadableStream, WritableStream, TransformStream,
  CountQueuingStrategy, ByteLengthQueuingStrategy,
} = require('node:stream/web');

async function capture() {
  const events = [];
  const strategy = {
    highWaterMark: 1,
    size(value) {
      assert.equal(this, undefined);
      events.push('size ' + value);
      return 1;
    },
  };
  const source = {
    get pull() {
      events.push('get pull');
      return function(controller) {
        assert.equal(this, source);
        events.push('pull');
        controller.enqueue('z');
        controller.close();
      };
    },
  };
  const sink = {
    write(value, controller) {
      assert.equal(this, sink);
      assert.equal(controller.signal.aborted, false);
      events.push('write ' + value);
    },
    close() {
      assert.equal(this, sink);
      assert.equal(arguments.length, 0);
      events.push('end');
    },
  };
  const input = new ReadableStream(source);
  const output = new WritableStream(sink, strategy);
  const fail = () => assert.fail('property was read again');
  Object.defineProperty(source, 'pull', { get: fail });
  strategy.size = sink.write = sink.close = fail;
  await input.pipeTo(output);
  assert.deepEqual(events, ['get pull', 'pull', 'size z', 'write z', 'end']);

  const methods = {
    transform(value, controller) {
      assert.equal(this, methods);
      controller.enqueue(value + 1);
    },
    flush(controller) {
      assert.equal(this, methods);
      controller.enqueue(0);
    },
  };
  const transform = new TransformStream(methods);
  methods.transform = methods.flush = fail;
  const values = Array.fromAsync(ReadableStream.from([4, 8]).pipeThrough(transform));
  assert.deepEqual(await values, [5, 9, 0]);
}

function validate() {
  for (const [Ctor, key] of [[ReadableStream, 'pull'], [WritableStream, 'abort'],
                             [TransformStream, 'transform']]) {
    let started = false;
    assert.throws(() => new Ctor({ start() { started = true; }, [key]: 1 }),
      { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
    assert.equal(started, false);
    assert.throws(() => new Ctor({}, { highWaterMark: -1 }), { code: 'ERR_INVALID_ARG_VALUE' });
  }
  for (const [Ctor, size] of [[ByteLengthQueuingStrategy, 5], [CountQueuingStrategy, 1]]) {
    const strategy = new Ctor({ highWaterMark: '3' });
    const measure = strategy.size;
    assert.equal(measure, new Ctor({ highWaterMark: 2 }).size);
    assert.equal(measure({ byteLength: 5 }), size);
    assert.equal(strategy.highWaterMark, 3);
    assert.throws(() => Reflect.get(Ctor.prototype, 'size', {}), TypeError);
    assert.throws(() => new Ctor({}), { code: 'ERR_MISSING_OPTION' });
    assert.equal(inspect(strategy), Ctor.name + ' { highWaterMark: 3 }');
  }
}

let complete = false;
process.on('exit', () => assert(complete, 'stream callbacks did not finish'));
validate();
capture().then(() => {
  complete = true;
  console.log('stream hooks checked');
}, error => { console.error(error); process.exitCode = 1; });
