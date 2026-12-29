'use strict';
const assert = require('node:assert/strict');
const { Readable, finished, promises } = require('node:stream');
const { AsyncLocalStorage, createHook, executionAsyncId } = require('node:async_hooks');
const consumers = require('node:stream/consumers');

async function context(web) {
  const storage = new AsyncLocalStorage();
  let controller, close;
  const source = web
    ? new ReadableStream({ start(c) { controller = c; } })
    : new Readable({ read() {} });
  const ids = new Map();
  const hooks = createHook({
    init(id, type, parent) { if (type === 'STREAM_END_OF_STREAM') ids.set(id, parent); },
  }).enable();
  const registered = executionAsyncId();
  try {
    const completion = new Promise((resolve, reject) => {
      storage.run('consumer', () => {
        close = finished(source, function(error) {
          if (error) return reject(error);
          try {
            assert.equal(storage.getStore(), 'consumer');
            assert.equal(ids.get(executionAsyncId()), registered);
            resolve();
          } catch (failure) { reject(failure); }
        });
      });
    });
    await storage.run('producer', async () => {
      if (web) controller.close();
      else { source.push(null); source.resume(); }
      await completion;
      assert.equal(storage.getStore(), 'producer');
    });
    assert.equal(storage.getStore(), undefined);
    console.log('context', web);
  } finally {
    close?.();
    hooks.disable();
    storage.disable();
  }
}

async function main() {
  await context(false);
  await context(true);

  const empty = Readable.from([]);
  assert.throws(() => promises.finished(empty, { cleanup: 'yes' }), { code: 'ERR_INVALID_ARG_TYPE' });
  const pending = promises.finished(empty, { cleanup: true });
  empty.resume();
  await pending;
  assert.equal(empty.listenerCount('end'), 0);

  const parts = [new Uint8Array([0xe3, 0x81]), 'middle', new Uint8Array([0x82, 0xc2])];
  assert.equal(await consumers.text(parts), 'middleあ\ufffd');
  const obj = { toString() { return 'custom'; } };
  const binary = [obj, new Uint16Array([0x4241]), new Blob(['tail'])];
  assert.equal((await consumers.buffer(binary)).toString(), 'customABtail');
  assert.deepEqual(await consumers.bytes(binary), new Uint8Array(await consumers.arrayBuffer(binary)));
  await assert.rejects(consumers.text([obj]), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.deepEqual(await consumers.json(['{"n":', Buffer.from('7}')]), { n: 7 });

  const input = Readable.from([1, 2]);
  input.map = () => assert.fail('the public map was overridden');
  assert.deepEqual(await input.flatMap(n => [n, n + 3]).toArray(), [1, 4, 2, 5]);
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
