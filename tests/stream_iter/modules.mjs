import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import iter, { Stream, bytes, from, fromSync, text, toReadableSync, toAsyncStreamable } from 'node:stream/iter';
import { compressGzipSync, decompressGzipSync } from 'node:zlib/iter';

assert.equal(iter, createRequire(import.meta.url)('stream/iter'));
assert.equal(Stream, iter.Stream);
assert.equal(bytes, iter.bytes);
assert.equal(typeof Readable.prototype[toAsyncStreamable], 'function');
const input = 'split ❄ input';
const content = Stream.pullSync(fromSync([input.slice(0, 6), input.slice(6)]),
                                compressGzipSync(), decompressGzipSync());
const output = toReadableSync(content);
assert.equal(await text(from(output)), input);
console.log('named exports', Stream.from === from, output.readableEnded);
