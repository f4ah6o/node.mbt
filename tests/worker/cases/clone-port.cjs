const wt = require('worker_threads');
const { port1: a, port2: b } = new MessageChannel();
const { port1: c, port2: d } = new MessageChannel();
const ab = new ArrayBuffer(4);
const view = new Uint8Array(ab);
view[1] = 11;
const data = { ab, view, d };
data.self = data;
try { structuredClone(data, { transfer: [ab] }); }
catch (err) { console.log(err.name, err.code, ab.byteLength); }
const next = structuredClone(data, { transfer: [ab, d] });
console.log(next.self === next, next.ab === next.view.buffer, next.view[1], ab.byteLength);
c.postMessage('queued');
a.postMessage({ port: next.d, other: next.d }, { transfer: [next.d] });
b.onmessage = event => {
  const { port, other } = event.data;
  console.log('transfer', port === other, port === event.ports[0], event.ports.length);
  console.log('queued', wt.receiveMessageOnPort(port).message);
  port.postMessage('back');
  console.log(wt.receiveMessageOnPort(c).message);
  port.close(); b.close();
};
