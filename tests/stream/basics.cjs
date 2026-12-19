'use strict';
const {Readable, Writable, PassThrough, Stream, Duplex, Transform} = require('node:stream');
const log = [];
const pass = new PassThrough();
log.push([pass instanceof Readable,pass instanceof Writable,pass instanceof Duplex,pass instanceof Transform,pass instanceof Stream]);
for(const e of ['pause','resume','data','drain','end','prefinish','finish','close','error']) pass.on(e,c=>log.push(e+':'+(c||'')));
log.push('write:'+pass.write('a',()=>log.push('write cb')));
pass.end('b',()=>log.push('end cb'));
log.push('ready');
process.nextTick(()=>log.push('tick'));
setImmediate(()=>console.log(JSON.stringify(log)));
const r = new Readable({read(){},highWaterMark:2});
console.log(JSON.stringify([r.push('ab'),r.push('cd'),r.readableLength,r.read(5),r.readableLength,r.readableHighWaterMark]));
r.push(null);
console.log(JSON.stringify([r.read(5)?.toString(),r.readableLength,r.readableEnded]));
const obj = new Readable({objectMode:true, read(){}});
for(const value of [undefined, 0, '', false, {n:4}]) {
  obj.push(value);
  if (obj.read() !== value) throw Error('object identity');
}
const sink = new Writable({highWaterMark:1,write(c,e,cb){cb()}});
console.log(JSON.stringify([sink.write('abc'), sink.writableLength,sink.writableNeedDrain]));
sink.end();
const parts = new Readable({read(){}});
parts.push('abc');
parts.push('def');
parts.unshift('yz');
parts.push(null);
console.log(JSON.stringify([parts.read(3).toString(), parts.read(1).toString(), parts.read().toString(), parts.read()]));
