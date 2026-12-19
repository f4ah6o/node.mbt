'use strict';

// Exercise webpack's actual filesystem-cache encoder and decoder. Its
// values section embeds a v8 payload followed by out-of-line Buffers.
const assert = require('node:assert/strict');
const { readFileSync, writeFileSync } = require('node:fs');
const BinaryMiddleware = require('webpack/lib/serialization/BinaryMiddleware');
const [, , command, filename] = process.argv;
const codec = new BinaryMiddleware();
const input = [
  'source/entry.mjs', 'ローカル', true, false, null, undefined, -1234, 1.25, 1234567890123456789n,
  Buffer.from('dummy source'), Buffer.from([0, 240, 255]), Buffer.alloc(0), 'tail'
];
if (command === 'write') {
  const chunks = codec.serialize(input.slice(), {});
  assert.equal(chunks.length > 1, true);
  writeFileSync(filename, Buffer.concat(chunks));
  console.log('webpack cache written');
} else {
  const bytes = readFileSync(filename);
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 17) chunks.push(bytes.subarray(i, i + 17));
  assert.deepEqual(codec.deserialize(chunks, {}), input);
  console.log('webpack cache read');
}
