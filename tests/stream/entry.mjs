import Stream, { Readable, Writable, Transform, PassThrough, promises } from 'node:stream';
import { once, EventEmitter } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { text } from 'node:stream/consumers';
import { ReadableStream } from 'node:stream/web';

const result = [];
await pipeline(Readable.from(['a','b']), new Transform({
  transform(chunk, enc, done) { done(null, chunk.toString().toUpperCase()); },
}), new Writable({
  write(chunk, enc, done) { result.push(chunk.toString()); done(); },
}));
console.log(JSON.stringify([result, promises.pipeline === pipeline, Stream.Readable === Readable]));
const source = new PassThrough();
const ended = once(source, 'end');
source.end('abc');
console.log(await text(Readable.toWeb(source)));
await ended;
const e = new EventEmitter();
const wait = once(e, 'x');
queueMicrotask(()=>e.emit('x','ok'));
console.log(JSON.stringify(await wait));
console.log(await text(ReadableStream.from(['東京','駅'])));
console.log('complete');
