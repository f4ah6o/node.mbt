'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;

async function exercise(method, target, cancel) {
  const path = [method, target, cancel].join('-');
  const handle = target === 'path' ? null : await fsp.open(path, 'w+');
  const original = new AbortController();
  const replacement = new AbortController();
  const options = { encoding: 'utf8', mode: 0o600, signal: original.signal, flush: false };
  const trace = [];
  const observed = new Proxy(options, {
    get(object, key) { trace.push(key); return object[key]; },
    ownKeys(object) { trace.push('copy'); return Reflect.ownKeys(object); }
  });
  let closed = false;
  const data = {
    get [Symbol.iterator]() { assert.fail('the async iterator takes precedence'); },
    get [Symbol.asyncIterator]() {
      trace.push('asyncIterator');
      return async function* () {
        try {
          yield 'a';
          // The writer is already consuming the iterable. A later update
          // to the options object cannot replace the in-use AbortSignal.
          options.signal = replacement.signal;
          options.encoding = 'utf16le';
          options.flush = 'invalid';
          Object.defineProperty(options, 'mode', { get() { assert.fail('unexpected option read'); } });
          if (cancel) original.abort('stop');
          else replacement.abort('ignore');
          yield Buffer.alloc(0);
          yield 'é';
          yield new DataView(Uint8Array.of(1, 2, 3).buffer, 1);
        } finally {
          closed = true;
        }
      };
    }
  };
  try {
    const pending = target === 'method' ? handle[method](data, observed) :
      fsp[method](handle ?? path, data, observed);
    trace.push('returned');
    if (cancel) await assert.rejects(pending, { code: 'ABORT_ERR', cause: 'stop' });
    else await pending;
    assert.equal(closed, true);
  } finally {
    if (handle) await handle.close();
  }
  assert.equal(fs.readFileSync(path).toString('hex'), cancel ? '61' : '61c3a90203');
  console.log(path, trace.join(','));
}

async function main() {
  for (const target of ['path', 'method', 'handle']) {
    for (const method of ['writeFile', 'appendFile']) {
      for (const cancel of [false, true]) await exercise(method, target, cancel);
    }
  }

  const options = {};
  const pending = fsp.writeFile('job', 'complete', options);
  options.signal = AbortSignal.abort('late');
  await assert.rejects(pending, { code: 'ABORT_ERR', cause: 'late' });
  assert.equal(fs.readFileSync('job', 'utf8'), 'complete');
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
