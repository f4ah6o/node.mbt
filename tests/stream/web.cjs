'use strict';
const { Readable, Writable } = require('node:stream');
const web = require('node:stream/web');
const { text, json } = require('node:stream/consumers');
const { finished } = require('node:stream/promises');
const log = x => console.log(JSON.stringify(x));
(async () => {
  log([web.ReadableStream === ReadableStream, web.TransformStream === TransformStream]);
  const source = new ReadableStream({start(c) { c.enqueue('a'); c.enqueue('b'); c.close(); }});
  const reader = source.getReader();
  log([source.locked, Readable.isDisturbed(source), Readable.isReadable(source)]);
  const a = await reader.read();
  log([a, Readable.isDisturbed(source), await reader.read(), await reader.read()]);
  reader.releaseLock();
  log([source.locked, Readable.isReadable(source)]);
  const native = Readable.from([Buffer.from('片'),Buffer.from('分')],{ objectMode:false });
  const bytes = Readable.toWeb(native);
  const [left, right] = bytes.tee();
  const parsed = await text(left);
  const again = await text(Readable.fromWeb(right));
  log([parsed,again,native.readableEnded]);
  const webSource = new ReadableStream({
    start(c) { c.enqueue('{"x":'); c.enqueue('3}'); c.close(); },
  });
  log(await json(webSource));
  const results = [];
  await ReadableStream.from([2,3,4])
    .pipeThrough(new TransformStream({
      transform(n,c) { c.enqueue(n*2); },
      flush(c) { c.enqueue(0); },
    }))
    .pipeTo(new WritableStream({write(value){results.push(value)},close(){results.push('end')}}));
  log(results);
  const collect = [];
  const sink = Writable.fromWeb(new WritableStream({
    write(value) { collect.push(Buffer.from(value).toString()); },
    close() { collect.push('done'); },
  }));
  sink.write('xyz');
  sink.end('!');
  await finished(sink);
  log(collect);
  const buf = new Uint8Array([1,2,3,4,5]);
  const binary = new ReadableStream({type:'bytes',start(c){c.enqueue(buf);c.close()}});
  const byob = binary.getReader({mode:'byob'});
  const view = new Uint8Array(2);
  const head = await byob.read(view);
  const tail = await byob.read(new Uint8Array(5));
  log([buf.byteLength,view.byteLength,[...head.value],head.done,[...tail.value],tail.done,(await byob.read(new Uint8Array(1))).done]);
  const strings = await Array.fromAsync(
    ReadableStream.from(['x','y','z']).pipeThrough(new TextEncoderStream()).pipeThrough(new TextDecoderStream())
  );
  log(strings.join(''));
  const abort = new ReadableStream({start(c){c.error(new Error('web error'));}});
  try { await abort.getReader().read(); } catch (err) { log([err.message, Readable.isErrored(abort)]); }
  let reason;
  const cancel = new ReadableStream({cancel(value){reason=value;}});
  await cancel.cancel('end');
  log([reason,Readable.isDisturbed(cancel)]);
  log(await Array.fromAsync([1,Promise.resolve(3),5],async (x,index)=>x+index));
  console.log('complete');
})().catch(err=>{console.error(err);process.exitCode=1;});
