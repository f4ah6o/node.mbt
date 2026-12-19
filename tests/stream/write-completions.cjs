'use strict';
const { Writable } = require('node:stream');
const { createHook } = require('node:async_hooks');
const turn = () => new Promise(resolve => setImmediate(resolve));

async function bufferedFailure(autoDestroy) {
  const events = [];
  const problem = Error('failure');
  const stream = new Writable({ autoDestroy, write(chunk, encoding, done) { done(problem); } });
  function record(name) {
    return function(error) {
      events.push([name, error === problem, error?.code, stream.writableLength,
        stream._writableState.pendingcb, stream.destroyed]);
    };
  }
  stream.on('error', record('error'));
  for (const value of ['a', 'bb', 'ccc']) stream.write(value, record(value));
  stream.end(record('end'));
  await turn();
  console.log(JSON.stringify([autoDestroy, events]));
}

async function sameCallback() {
  let ticks = 0;
  const hook = createHook({ init(id, type) { if (type === 'TickObject') ticks++; } });
  const events = [];
  const stream = new Writable({ write(data, encoding, done) { done(); } });
  function first(error) { events.push(['a', error === null, this === undefined]); }
  function second(error) { events.push(['b', error === null, this === undefined]); }
  hook.enable();
  for (const callback of [first, first, second, first]) stream.write('x', callback);
  hook.disable();
  stream.end(function(error) { events.push(['end', error === null, Array.isArray(this)]); });
  await turn();
  console.log(JSON.stringify([ticks, events]));
}

async function encodings() {
  for (const input of ['utf-8', 'UTF8', 'Ascii', 'bad', {}, Symbol('bad')]) {
    try {
      const stream = new Writable({ defaultEncoding:input });
      const initial = stream._writableState.defaultEncoding;
      stream.setDefaultEncoding(input);
      console.log(initial, stream._writableState.defaultEncoding);
    } catch (error) { console.log(error.code, error.message); }
  }
  const stream = new Writable({ write(data, encoding, done) {
    console.log(data.length, encoding);
    done();
  } });
  stream.write(Buffer.of(42), 'buffer');
  stream.write(new Uint8Array(2), 'buffer');
  stream.end();
}

(async () => {
  await bufferedFailure(true);
  await bufferedFailure(false);
  await sameCallback();
  await encodings();
})().catch(error => { console.error(error); process.exitCode = 1; });
