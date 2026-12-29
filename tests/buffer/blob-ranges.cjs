'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { File } = require('node:buffer');
const { MessageChannel } = require('node:worker_threads');
const { inspect } = require('node:util');

let finished = false;
process.on('exit', () => assert.ok(finished));

async function chunks(blob, size) {
  const reader = blob.stream().getReader(size ? { mode: 'byob' } : {});
  const parts = [];
  for (;;) {
    const { value, done } = await reader.read(size ? new Uint8Array(size) : undefined);
    if (done) {
      if (size) assert.equal(value.byteLength, 0);
      break;
    }
    assert.ok(value.byteLength);
    parts.push(Buffer.from(value).toString('hex'));
    value.fill(0);
  }
  await reader.closed;
  return parts;
}

async function copy(blob) {
  const { port1, port2 } = new MessageChannel();
  try {
    const result = once(port2, 'message');
    port1.postMessage([blob, blob]);
    const [[a, b]] = await result;
    assert.equal(a, b);
    return a;
  } finally {
    port1.close();
    port2.close();
  }
}

async function order(parts) {
  const events = [];
  const b = new Blob(parts);
  const a = b.arrayBuffer().then(() => events.push('buffer'));
  const t = b.text().then(() => events.push('text'));
  const u = b.bytes().then(() => events.push('bytes'));
  for (let i = 0; i < 7; i++) {
    await Promise.resolve();
    events.push(i);
  }
  await Promise.all([a, t, u]);
  console.log(b.size, events.join(','));
}

(async () => {
  const input = Uint8Array.of(0, 65, 66, 0);
  const b = new Blob(['head', input.subarray(1, 3), new Blob(['cd', 'ef'])]);
  input.fill(0);
  const f = new File([b.slice(3, -1), 'z'], 'ranges.txt', {
    type: 'TEXT/PLAIN', lastModified: 20,
  });
  for (const v of [f, structuredClone(f), await copy(f)]) {
    assert.deepEqual(await chunks(v), ['64', '4142', '6364', '65', '7a']);
    assert.deepEqual(await chunks(v, 1), ['64', '41', '42', '63', '64', '65', '7a']);
    assert.equal(await v.text(), 'dABcdez');
    console.log(inspect(v));
  }
  assert.deepEqual(await chunks(new Blob(), 4), []);

  let tree = new Blob(['A', 'B']);
  for (let i = 0; i < 15; i++) tree = new Blob([tree, tree]);
  assert.equal(await tree.slice(-7).slice(2).text(), 'BABAB');

  const text = [];
  const split = new Blob([Uint8Array.of(0xf0, 0x9f), Uint8Array.of(0x98, 0x80), 'é']);
  for await (const value of split.textStream()) text.push(value);
  assert.deepEqual(text, ['😀', 'é']);
  for (const parts of [[], ['a'], ['a', 'b', 'c'], [b.slice(1, 6), '']]) await order(parts);
  finished = true;
})().catch(err => { console.error(err); process.exitCode = 1; });
