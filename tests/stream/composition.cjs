'use strict';
const { Readable, Writable, PassThrough, compose, pipeline } = require('node:stream');
const { once } = require('node:events');
const counts = stream => ['end', 'close', 'error', 'finish', 'data'].map(event => stream.listenerCount(event));

(async () => {
  const input = new Readable({ objectMode:true, read() { this.push(null); } });
  const out = compose(input, async function* convert(source) {
    for await (const item of source) yield String(item);
  });
  console.log(JSON.stringify(['composed', counts(input)]));
  out.resume();
  await once(out, 'close');
  console.log(JSON.stringify(['closed', counts(input)]));
  const src = Readable.from(['one', 'two']);
  const through = new PassThrough({ objectMode:true });
  const data = [];
  const sink = new Writable({ objectMode:true,
    write(chunk, _, done) { data.push(chunk); setImmediate(done); } });
  const complete = new Promise((resolve, reject) => pipeline(src, through, sink, error => {
    if (error) reject(error);
    else resolve();
  }));
  console.log(JSON.stringify(['initial', counts(src), counts(through), counts(sink)]));
  await complete;
  console.log(JSON.stringify(['finished', data, counts(src), counts(through), counts(sink)]));
  const tail = new PassThrough({ objectMode:true });
  const source = Readable.from([1,2]);
  await new Promise((resolve, reject) => pipeline(source, tail, error => error ? reject(error) : resolve()));
  console.log('tail', source.listenerCount('error') > 0, tail.listenerCount('error'), tail.read(), tail.read());
})().catch(error => { console.error(error); process.exitCode = 1; });
