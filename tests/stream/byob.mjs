import { Readable } from 'node:stream';

const log = value => console.log(JSON.stringify(value));
const bytes = item => item.value &&
  [...new Uint8Array(item.value.buffer, item.value.byteOffset, item.value.byteLength)];

for (const mode of [undefined, 'byob']) {
  const rs = new ReadableStream({
    type:'bytes', autoAllocateChunkSize:4,
    pull(c) {
      const request = c.byobRequest, view = request.view;
      log([view.byteLength, view.byteOffset]);
      view.set([1,2,3]);
      request.respond(3);
      log([view.byteLength, request.view]);
      c.close();
    },
  });
  const reader = rs.getReader({ mode });
  const first = await reader.read(new Uint16Array(3));
  const second = await reader.read(new Uint8Array(2));
  log([first.value.constructor.name, bytes(first), first.done, bytes(second), second.done]);
}
{
  let count = 0;
  const rs = new ReadableStream({
    type:'bytes',
    pull(c) {
      const request = c.byobRequest;
      const part = request.view.subarray(0, 2);
      part.set([++count,++count]);
      request.respondWithNewView(part);
      log([part.byteLength,request.view]);
      if (count === 4) c.close();
    },
  });
  const reader = rs.getReader({ mode:'byob' });
  const view = new Uint16Array(new ArrayBuffer(10),2,3);
  const first = await reader.read(view,{min:2});
  log([view.byteLength,first.value.byteOffset,bytes(first),first.done]);
}
{
  let controller;
  const rs = new ReadableStream({ type:'bytes', start(c){ controller = c; } });
  const reader = rs.getReader({ mode:'byob' });
  const pending = reader.read(new Uint16Array(4),{min:2});
  const request = controller.byobRequest;
  const view = request.view;
  controller.enqueue(new Uint8Array([1,2,3]));
  controller.enqueue(new Uint8Array([4,5]));
  const first = await pending;
  controller.close();
  const tail = await reader.read(new Uint8Array(4));
  log([view.byteLength, request.view, bytes(first), first.done, bytes(tail), tail.done]);
}
for (const mode of [undefined,'byob']) {
  let controller;
  const rs = new ReadableStream({
    type:'bytes', autoAllocateChunkSize:4, start(c) { controller = c; },
  });
  const reader = rs.getReader({ mode });
  const pending = reader.read(new Uint8Array(3));
  const request = controller.byobRequest;
  controller.close();
  log([request.view.byteLength, controller.byobRequest === request]);
  request.respond(0);
  const end = await pending;
  log([end.done,bytes(end),request.view]);
}
for (const min of [0,-1,1.5,'2',4]) {
  const reader = new ReadableStream({ type:'bytes' }).getReader({ mode:'byob' });
  try { await reader.read(new Uint16Array(3),{min}); }
  catch (err) { log([err.name,err.code]); }
  await reader.cancel();
}
{
  const source = Readable.from([Buffer.from([7,8,9])], { objectMode:false });
  const rs = Readable.toWeb(source, { type:'bytes' });
  const reader = rs.getReader({ mode:'byob' });
  const item = await reader.read(new Uint8Array(4));
  log([bytes(item), item.done, (await reader.read(new Uint8Array(4))).done]);
}
console.log('complete');
