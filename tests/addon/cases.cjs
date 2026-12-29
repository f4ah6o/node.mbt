'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { isMainThread, Worker, parentPort } = require('node:worker_threads');
const { AsyncLocalStorage, createHook } = require('node:async_hooks');
const file = require.resolve('./fixture.node');

function load() {
  const binding = require('./fixture.node');
  assert.equal(binding.file, pathToFileURL(file).href);
  assert.equal(binding.release, process.release.name);
  assert.equal(String(binding.version), process.versions.napi);
  assert.equal(require('./fixture'), binding);
  assert.equal(require.cache[file].exports, binding);
  return binding;
}

function basic() {
  const api = load();
  const receiver = { left: 7 };
  assert.equal(api.invoke(receiver, function(right) {
    assert.equal(this, receiver);
    return api.add(this.left, right);
  }, 8), 15);
  const thrown = new RangeError('dummy');
  assert.equal(api.invoke(receiver, () => { throw thrown; }, 0), thrown);
  assert.throws(() => api.add(1), { code: 'ERR_COUNT', name: 'TypeError' });
  assert.equal(api.add(1.25, 1.75), 3);
  const top = {};
  top.loop = top;
  assert.equal(api.invoke(null, item => item.loop, top), top);
  return [api.version, api.add(0.25, -7), api.add.name, process.dlopen.length];
}

function binary() {
  const api = load();
  const source = new Uint8Array([0xff, 1, 2, 3, 4, 5, 6, 0]);
  const result = api.mutate(source.subarray(2, 6));
  assert.equal(result.buffer, source.buffer);
  assert.equal(result.byteOffset, 2);
  assert.equal(result.length, 4);
  assert(Buffer.isBuffer(result));
  assert.throws(() => api.mutate(new Uint16Array(1)), { code: 'ERR_BYTES' });
  assert.throws(() => api.mutate(new Uint8Array(0)), { code: 'ERR_BYTES' });
  return [[...source], [...result]];
}

function large() {
  const api = load();
  const size = 2 ** 32 + 17;
  const view = api.largeView(size);
  assert.equal(view.buffer.byteLength, size);
  assert.equal(view.byteOffset, size - 4);
  assert.deepEqual([...view], [0, 0, 0, 0]);
  const prefix = new Uint8Array(view.buffer, 13, 4);
  prefix.fill(7);
  view.set([2, 3, 4, 5]);
  const result = api.mutate(view);
  assert(Buffer.isBuffer(result));
  assert.equal(result.buffer, view.buffer);
  assert.equal(result.byteOffset, view.byteOffset);
  assert.deepEqual([...view], [253, 3, 4, 80]);
  assert.deepEqual([...prefix], [7, 7, 7, 7]);
  return [result.byteOffset, [...result], [...prefix]];
}

function strings() {
  const api = load();
  const held = [];
  for (const wide of [false, true]) {
    const inputs = ['', 'zero', 'one\0two', 'éÀÿ', 'é'.repeat(111)];
    if (wide) inputs.push('東京🐟', '\ud83d\0🐟', '\udfff', '界'.repeat(111));
    for (const input of inputs) {
      for (const automatic of [false, true]) {
        const expected = automatic ? input.split('\0')[0] : input;
        const [value, copied] = api.externalString(input, wide, automatic);
        held.push({value, copied, expected});
      }
    }
  }
  // Only empty values release storage at construction. Check before using
  // the strings as keys, since each engine may internalize keys differently.
  const empty = held.filter(item => item.expected.length === 0).length;
  assert.equal(fs.readFileSync('finalizers.log', 'utf8'), 'S'.repeat(empty));
  const results = [];
  for (const {value, copied, expected} of held) {
    assert.equal(copied, false);
    assert.equal(value, expected);
    assert.equal(value.length, expected.length);
    assert.equal(JSON.stringify(value), JSON.stringify(expected));
    assert.equal(Buffer.from(value).toString('hex'), Buffer.from(expected).toString('hex'));
    assert.equal(value.slice(1, -1), expected.slice(1, -1));
    assert.equal('x' + value + 'y', 'x' + expected + 'y');
    assert.deepEqual([...value.matchAll(/./gu)].map(m => m.index),
                     [...expected.matchAll(/./gu)].map(m => m.index));
    assert.equal(new Map([[value, 'v']]).get(expected), 'v');
    assert.equal({ [value]: 5 }[expected], 5);
    results.push([copied, value.length, value.indexOf('é'), value.isWellFormed()]);
  }
  // exercise() also compares the contents of finalizers.log after exit.
  globalThis.externalStrings = held.filter((_, index) => index % 2 === 0);
  return results;
}

async function work() {
  const api = load();
  const store = new AsyncLocalStorage();
  const resources = new Set(), events = { init: 0, before: 0, after: 0, destroy: 0 };
  const hook = createHook({
    init(id, type) { if (type === 'NativeJob') { resources.add(id); ++events.init; } },
    before(id) { if (resources.has(id)) ++events.before; },
    after(id) { if (resources.has(id)) ++events.after; },
    destroy(id) { if (resources.has(id)) ++events.destroy; },
  }).enable();
  const values = await Promise.all(Array.from({length: 24}, (_, i) =>
    store.run('job-' + i, async () => {
      let result;
      try { result = await api.work(i - 8); }
      catch (reason) { assert(i < 8); result = reason; }
      assert.equal(store.getStore(), 'job-' + i);
      return result;
    })));
  await new Promise(resolve => setImmediate(resolve));
  hook.disable();
  assert.deepEqual(events, { init: 24, before: 24, after: 24, destroy: 24 });
  assert.deepEqual(values, Array.from({length: 24}, (_, i) => (i - 8) * 3));
  return [events, values];
}

async function thread() {
  const api = load(), items = [], store = new AsyncLocalStorage();
  await store.run('producer', () => new Promise((resolve, reject) => {
    api.stream(i => {
      // A thread-safe function enters a fresh native execution context.
      if (store.getStore() !== undefined) reject(new Error('producer frame leaked'));
      items.push(i);
      if (items.length === 128) resolve();
    });
  }));
  assert.deepEqual(items, Array.from({length: 128}, (_, i) => i + 1));
  return [items.length, items[0], items.at(-1)];
}

function lifetime() {
  const api = load();
  const observed = api.observe();
  assert.equal(observed.bytes.toString(), 'test!');
  globalThis.retained = observed;
  return [Buffer.isBuffer(observed.bytes), typeof observed.token];
}

function loading() {
  const first = load();
  delete require.cache[file];
  const second = load();
  assert.notEqual(first, second);
  const target = { exports: {} };
  assert.equal(process.dlopen(target, file, require('node:os').constants.dlopen.RTLD_NOW), undefined);
  const filename = 'value %#.node';
  fs.copyFileSync(file, filename);
  const encoded = require('./' + filename);
  assert.equal(encoded.file, pathToFileURL(filename).href);
  return [first.add(1, 2), second.add(3, 4), target.exports.add(5, 6), encoded.add(7, 8)];
}

function errors(disabled) {
  const actions = disabled ? [() => require('./fixture.node'), () => process.dlopen({exports:{}}, file)] :
    [() => require('./bad.node'), () => process.dlopen({exports:{}}, './bad.node'),
     () => process.dlopen({exports:{}}, './absent.node'), () => process.dlopen(),
     () => process.dlopen(null, './bad.node'), () => process.dlopen({exports:{}}, './bad.node', 'bad')];
  const messages = [];
  for (const action of actions) {
    try { action(); } catch (error) { messages.push([error.name, error.code, error.message]); }
  }
  assert.equal(messages.length, actions.length);
  assert.equal(require.cache[require.resolve(disabled ? './fixture.node' : './bad.node')], undefined);
  return messages;
}

async function workers() {
  const main = load();
  const others = await Promise.all([1, 2, 3].map(() => new Promise((resolve, reject) => {
    let message;
    const worker = new Worker(__filename);
    worker.once('message', value => { message = value; });
    worker.once('error', reject);
    worker.once('exit', code => code || !message ? reject(new Error('worker ' + code)) : resolve(message));
  })));
  assert.deepEqual(others, [42, 42, 42]);
  return [main.add(5, 4), ...others];
}

async function main() {
  if (!isMainThread) {
    const api = load();
    parentPort.postMessage(await api.work(api.add(4, 10)));
    return;
  }
  const tests = { basic, binary, large, strings, work, thread, lifetime, loading, workers,
    errors: () => errors(false), disabled: () => errors(true) };
  console.log(JSON.stringify(await tests[process.argv[2]]()));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
