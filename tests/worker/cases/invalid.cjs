const wt = require('worker_threads');
const { port1: a, port2: b } = new MessageChannel();
const ab = new ArrayBuffer(16);
const locked = {};
wt.markAsUncloneable(locked);
wt.markAsUntransferable(ab);
console.log(wt.isMarkedAsUntransferable(ab), wt.isMarkedAsUntransferable({}));
for (const f of [
  () => new wt.Worker('relative.js'),
  () => new wt.Worker(123),
  () => new wt.Worker(null, { eval: true }),
  () => new wt.Worker('./file', { argv: 'bad' }),
  () => new wt.MessagePort(),
  () => wt.receiveMessageOnPort({}),
  () => a.postMessage(),
  () => a.postMessage(1, 42),
  () => a.postMessage(a, [a]),
  () => a.postMessage(b),
  () => a.postMessage({}, [ab]),
  () => a.postMessage({}, [new Uint8Array(1)]),
  () => a.postMessage(locked),
  () => structuredClone(locked),
]) {
  try { f(); console.log('accepted'); } catch (e) { console.log(e.name, e.code); }
}
console.log(ab.byteLength);
