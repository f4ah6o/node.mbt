'use strict';
const assert = require('node:assert/strict');
const hooks = require('node:async_hooks');
const z = require('node:zlib');
const compressed = z.deflateSync('message');
const ids = new Set();
const events = [];
const hook = hooks.createHook({
  init(id, type) {
    if (type === 'ZLIB') { ids.add(id); events.push('init'); }
  },
  before(id) { if (ids.has(id)) events.push('before'); },
  after(id) { if (ids.has(id)) events.push('after'); },
}).enable();
const run = (label, fn) => {
  events.length = 0;
  let result;
  try { result = fn().toString(); } catch (error) { result = error.code; }
  console.log(label, events.join(','), result);
};
run('complete', () => z.inflateSync(compressed));
run('truncated', () => z.inflateSync(compressed.subarray(0, 4)));
run('size', () => z.inflateSync(compressed, { maxOutputLength: 2 }));
run('junk', () => z.inflateSync(Buffer.concat([compressed, Buffer.of(1)]), { rejectGarbageAfterEnd: true }));
for (const method of ['inflateSync', 'gunzipSync', 'brotliDecompressSync', 'zstdDecompressSync']) {
  run(method, () => z[method]('bad'));
}
hook.disable();
assert.ok(ids.size);
console.log('done');
