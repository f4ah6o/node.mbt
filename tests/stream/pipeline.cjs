'use strict';
const { Readable, Writable, Transform, PassThrough } = require('node:stream');
const { pipeline, finished } = require('node:stream/promises');
const {once} = require('node:events');

(async () => {
  const calls = [];
  const uppercase = new Transform({
    transform(chunk, enc, cb) { cb(null, chunk.toString().toUpperCase()); },
    flush(cb) { this.push('!'); cb(); },
  });
  const sink = new Writable({
    highWaterMark: 2,
    write(chunk, _, done) {
      calls.push(chunk.toString());
      setImmediate(done);
    },
  });
  await pipeline(Readable.from(['ab','cd','ef']), uppercase, sink);
  console.log(JSON.stringify([calls, sink.writableFinished, sink.closed, uppercase.readableEnded]));
  const objectSink = new Writable({
    objectMode:true,
    write(obj, _, cb) { calls.push(obj.n); cb(); },
  });
  await pipeline([1,2,3], async function* transform(input) {
    for await (const n of input) yield {n: n*n};
  }, objectSink);
  console.log(JSON.stringify(calls));
  const output = await pipeline(Readable.from([2,4]), async iterable => {
    let sum = 0;
    for await (const n of iterable) sum += n;
    return sum;
  });
  console.log(output);
  const p = new PassThrough();
  const done = finished(p, {cleanup:true});
  p.resume();
  p.end('done');
  await done;
  console.log(JSON.stringify([p.readableEnded, p.writableFinished, p.closed, p.destroyed]));
  const paused = new Writable({ highWaterMark:1, write(c,e,d){ setImmediate(d); } });
  const drain = once(paused,'drain');
  console.log(JSON.stringify([paused.write('xx'),paused.writableLength,paused.writableNeedDrain]));
  await drain;
  console.log(JSON.stringify([paused.writableLength,paused.writableNeedDrain]));
  paused.end();
  const broken = new Transform({transform(chunk,_,cb){ cb(new Error('bad packet')); }});
  try { await pipeline(Readable.from(['a','b']), broken, new Writable({write(c,e,d){d()}})); }
  catch(e) { console.log(e.message); }
  const iter = Readable.from(['one','two','three']);
  const received = [];
  for await (const item of iter.iterator({destroyOnReturn:false})) {received.push(item); break;}
  for await (const item of iter) received.push(item);
  console.log(JSON.stringify(received));
  console.log('complete');
})().catch(err => { console.error(err); process.exitCode=1; });
