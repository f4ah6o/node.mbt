'use strict';
const {Readable,Writable,Duplex,Transform,PassThrough,duplexPair} = require('stream');
const {once} = require('events');
const log = x => console.log(JSON.stringify(x));
(async () => {
  const events = [];
  for (const Ctor of [Readable, Writable, Duplex]) {
    const s = new Ctor({read(){},write(c,e,d){d()}});
    for (const key of ['extra','readable','drain','end','finish','close','error','prefinish','data']) s.on(key, () => {});
    events.push(s.eventNames());
  }
  log(events);
  const leftSide = [], rightSide = [];
  const [left,right] = duplexPair({ highWaterMark:3 });
  left.on('data',d=>leftSide.push(d.toString()));
  right.on('data',d=>rightSide.push(d.toString()));
  const done = Promise.all([once(left,'end'),once(right,'end')]);
  left.write('ab'); left.end('cd');
  right.end('A');
  await done;
  log([leftSide,rightSide]);
  const data = [];
  const d = Duplex.fromWeb({
    readable:ReadableStream.from(['x','y']),
    writable:new WritableStream({write(c){data.push(c)}})
  }, {objectMode:true});
  d.end('z');
  log([await d.toArray(),data]);
  const doubled = Readable.from([1,2,3,4,5]).map(async i=>i*2,{concurrency:2});
  log(await doubled.filter(x=>x>2).drop(1).take(2).toArray());
  log(await Readable.from(['A','B']).flatMap(x=>[x,x.toLowerCase()]).toArray());
  log(await Readable.from([1,2,3]).reduce((acc,n)=>acc+n));
  log(await Readable.from([10,20]).some(n=>n>10));
  log(await Readable.from([10,20]).every(n=>n>10));
  log(await Readable.from([10,20]).find(n=>n>10));
  const seen = [];
  await Readable.from(['a','b']).forEach(s=>{ seen.push(s); });
  log(seen);
  log(await Readable.from([2,3,4]).compose(async function*(source) {
    for await (const item of source) yield item*item;
  }).toArray());
  console.log('complete');
})().catch(err=>{console.error(err);process.exitCode=1;});
