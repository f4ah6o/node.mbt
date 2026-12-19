import * as web from 'node:stream/web';
import { Writable } from 'node:stream';

const log = value => console.log(JSON.stringify(value));
const outcome = result => result.status === 'fulfilled' ? 'ok' :
  [result.reason.name, result.reason.code];
const collect = async stream => Buffer.concat(await Array.fromAsync(stream));

for (const format of ['deflate', 'deflate-raw', 'gzip', 'brotli']) {
  const cs = new CompressionStream(format);
  const writer = cs.writable.getWriter();
  const output = collect(cs.readable);
  await writer.write(new TextEncoder().encode('abc').buffer);
  const next = new TextEncoder().encode('x日本語y');
  await writer.write(new DataView(next.buffer, 1, next.length - 2));
  await writer.close();
  const data = await output;
  const decoded = ReadableStream.from([data.subarray(0, 3), data.subarray(3)])
    .pipeThrough(new DecompressionStream(format));
  log([format, (await collect(decoded)).toString()]);
  for (const chunks of [[Buffer.concat([data, Buffer.from([222, 173])])],
                        [data, Buffer.from([222, 173])]]) {
    const ds = new web.DecompressionStream(format);
    const writer = ds.writable.getWriter();
    const result = await Promise.allSettled([
      ...chunks.map(chunk => writer.write(chunk)),
      writer.close(), collect(ds.readable), writer.closed,
    ]);
    log(result.map(value => value.status));
  }
}
for (const Ctor of [web.CompressionStream, web.DecompressionStream]) {
  try { new Ctor('zstd'); } catch (err) { log([err.name, err.code, err.message]); }
  for (const value of [null, undefined, 3, {}, [], new SharedArrayBuffer(1),
                       new Uint8Array(new SharedArrayBuffer(1))]) {
    const c = new Ctor('gzip');
    const writer = c.writable.getWriter();
    const reader = c.readable.getReader();
    log((await Promise.allSettled([
      writer.write(value), reader.read(), writer.closed, reader.closed,
    ])).map(outcome));
  }
}
for (const objectMode of [true, false]) {
  for (const Ctor of [ArrayBuffer, SharedArrayBuffer]) {
    const array = new Ctor(4);
    const writable = new Writable({
      objectMode,
      write(chunk, _, done) {
        log([Ctor.name, objectMode, chunk === array, chunk.buffer === array, Buffer.isBuffer(chunk)]);
        done();
      },
    });
    const writer = Writable.toWeb(writable).getWriter();
    await writer.write(array);
    await writer.close();
  }
}
for (const clone of [true, false]) {
  const record = { value:42 };
  const [left,right] = web.ReadableStreamTee(ReadableStream.from([record]), clone);
  const a = (await left.getReader().read()).value;
  const b = (await right.getReader().read()).value;
  log([a === record, b === record, a.value, b.value]);
}
console.log('complete');
