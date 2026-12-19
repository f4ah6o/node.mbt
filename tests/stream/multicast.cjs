'use strict';
const { Readable, Writable } = require('stream');
const { finished } = require('stream/promises');
const { once } = require('events');
const print = x => console.log(JSON.stringify(x));
(async () => {
  const chunks = [], fast = [], slow = [];
  for (let i=0; i<32; i++) chunks.push(Buffer.alloc(1024, i));
  const source = Readable.from(chunks, { objectMode:false, highWaterMark:2048 });
  const first = new Writable({
    highWaterMark: 1024,
    write(chunk,encoding,done){fast.push([chunk.length,chunk[0]]);done()},
  });
  const second = new Writable({
    highWaterMark:2048,
    write(chunk,encoding,done){slow.push([chunk.length,chunk[0]]); setImmediate(done)},
  });
  source.pipe(first);
  source.pipe(second);
  await Promise.all([finished(source),finished(first),finished(second)]);
  print([fast.length,slow.length,JSON.stringify(fast)===JSON.stringify(slow),
    source.listenerCount('data'),source._readableState.pipesCount]);
  const combined = [];
  const from = new Readable({read(){}});
  const discard = new Writable({highWaterMark:1,write(c,e,d){setImmediate(d)}});
  const keep = new Writable({write(c,e,d){combined.push(c.toString());d()}});
  from.pipe(discard);
  from.pipe(keep);
  const paused = once(from,'pause');
  from.push('one');
  from.push('two');
  await paused;
  from.unpipe(discard);
  discard.end();
  from.push('three');
  from.push(null);
  await Promise.all([finished(keep),finished(discard)]);
  print(combined);
  const blocked = new Writable({highWaterMark: 2, write(c,e,d){setImmediate(d)}});
  let drain = 0;
  blocked.on('drain',()=>drain++);
  for (let i=0; i<6; i++) {
    if (!blocked.write('ab')) await once(blocked,'drain');
  }
  blocked.end();
  await finished(blocked);
  print([drain,blocked.writableLength,blocked.writableFinished]);
  console.log('complete');
})().catch(err=>{console.error(err);process.exitCode=1;});
