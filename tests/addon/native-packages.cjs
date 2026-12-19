'use strict';
// Require the normal public entry and also verify its native identity. The
// JavaScript fallbacks shipped with two of these packages must not mask an
// unsupported add-on or a resolution failure.
const assert = require('node:assert/strict');
const path = require('node:path');
const { isMainThread, parentPort, Worker } = require('node:worker_threads');

function load(name) {
  const entry = require.resolve(name);
  const exported = require(name);
  const file = entry.endsWith('.node') ? entry : require('node-gyp-build').path(path.dirname(entry));
  assert(file.endsWith('.node'));
  assert.equal(require.cache[file]?.exports, exported);
  assert.equal(require(file), exported);
  return [path.basename(file), exported];
}

function bufferUtil() {
  const [file, mod] = load('bufferutil');
  const original = Buffer.from('Node / 日本語 / \0 / \u{1f4e6}');
  const mask = Buffer.from([1, 2, 3, 4]);
  const out = Buffer.alloc(original.length + 8, 0xde);
  mod.mask(original, mask, out, 4, original.length);
  const wire = out.toString('hex');
  mod.unmask(out.subarray(4, -4), mask);
  assert.deepEqual(out.subarray(4, -4), original);
  assert.equal(out[0], 0xde);
  assert.equal(out.at(-1), 0xde);
  return [file, wire, out.toString('hex')];
}

function utf8() {
  const [file, valid] = load('utf-8-validate');
  const values = [Buffer.alloc(0), Buffer.from('valid\0\u{1f4e6}'), Buffer.from([255]),
    Buffer.from([0xe0, 0x80, 0x80]), Buffer.from([0xf0, 0x9f, 0x90]),
    Buffer.from('x'.repeat(65536) + '日本語')];
  const results = values.map(x => valid(x));
  assert.deepEqual(results, [true, true, false, false, false, true]);
  return [file, results];
}

async function snappy() {
  const [file, mod] = load('@napi-rs/snappy-linux-x64-gnu');
  const text = Buffer.from('example 👋 '.repeat(1200));
  const sync = mod.compressSync(text);
  const encoded = await mod.compress(text.subarray(0));
  assert(Buffer.isBuffer(sync));
  assert(Buffer.isBuffer(encoded));
  assert.deepEqual(encoded, sync);
  assert.deepEqual(await mod.uncompress(sync), text);
  assert.deepEqual(mod.uncompressSync(encoded), text);
  let failures = 0;
  try { mod.uncompressSync(Buffer.from([255])); } catch { ++failures; }
  try { await mod.uncompress(Buffer.from([255])); } catch { ++failures; }
  assert.equal(failures, 2);
  const queue = await Promise.all(Array.from({length: 16}, (_, i) =>
    mod.compress(Buffer.from('job' + i)).then(bytes => mod.uncompress(bytes))));
  assert.deepEqual(queue.map(x => x.toString()), Array.from({length: 16}, (_, i) => 'job' + i));
  return [file, sync.length, sync.subarray(0, 16).toString('hex'), failures, queue.length];
}

async function main(kind) {
  if (kind === 'bufferutil') return bufferUtil();
  if (kind === 'utf8') return utf8();
  if (kind === 'snappy') return snappy();
  const run = () => new Promise((resolve, reject) => {
    const worker = new Worker(__filename);
    let message;
    worker.once('message', x => { message = x; });
    worker.once('error', reject);
    worker.once('exit', code => {
      if (code || !message) return reject(new Error('worker exit ' + code));
      resolve(message);
    });
  });
  const sync = [bufferUtil(), utf8()];
  const others = await Promise.all([run(), run(), run()]);
  for (const message of others) assert.deepEqual(message, sync);
  return [others.length, sync];
}

if (!isMainThread) parentPort.postMessage([bufferUtil(), utf8()]);
else main(process.argv[2]).then(x => console.log(JSON.stringify(x)), error => { throw error; });
