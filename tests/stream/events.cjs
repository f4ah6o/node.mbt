'use strict';
const E = require('node:events');
const ee = new E.EventEmitter();
const updates = [];
function a(value) {
  updates.push(['a', value, this === ee]);
  this.off('x', b).on('x', c);
}
function b(value) { updates.push(['b', value]); }
function c(value) { updates.push(['c', value]); }
ee.on('newListener', (name, fn) => updates.push(['+',String(name), fn.name]));
ee.on('removeListener', (name, fn) => updates.push(['-',String(name), fn.name]));
ee.on('x', a).on('x', b).prependOnceListener('x', c);
console.log(JSON.stringify([ee.listenerCount('x'), ee.listeners('x').map(f=>f.name), ee.rawListeners('x')[0].listener === c]));
console.log(JSON.stringify([ee.emit('x', 1), ee.emit('x', 2), ee.listenerCount('x',c)]));
const key = Symbol('sym');
ee.once(key, c).on('__proto__', b).on('constructor', c);
console.log(JSON.stringify(ee.eventNames().map(String)));
ee.emit(key, 'once');
ee.emit('__proto__', 3);
ee.removeAllListeners();
console.log(JSON.stringify(updates));
const monitors = [];
ee.on(E.errorMonitor, e => monitors.push('monitor:' + e.message));
try { ee.emit('error', new Error('failed')); } catch (e) { monitors.push('thrown:' + e.message); }
ee.once('error', e => monitors.push('handled:' + e.message));
ee.emit('error', new Error('handled'));
try { ee.emit('error', 42); } catch (e) { monitors.push([e.code,e.context]); }
console.log(JSON.stringify(monitors));
E.setMaxListeners(2, ee);
console.log(JSON.stringify([ee.getMaxListeners(), E.getMaxListeners(ee), ee.emit('missing')]));
for (const run of [() => ee.on('x',0), () => ee.off('x',null), () => ee.setMaxListeners(-1)]) {
  try { run(); } catch (e) { console.log(e.code); }
}
const sub = new E({ captureRejections:true });
sub[E.captureRejectionSymbol] = (error, name, ...args) => console.log(JSON.stringify(['caught',error.message, name, args]));
sub.on('async',async () => { throw new Error('async-error'); });
sub.emit('async', 'test');
(async () => {
  const emitter = new E();
  const wait = E.once(emitter, 'answer');
  emitter.emit('answer', true, 'right');
  console.log(JSON.stringify([await wait, emitter.listenerCount('error')]));
  const events = E.on(emitter, 'data', {close:['end']});
  emitter.emit('data','one');
  emitter.emit('data','two',2);
  emitter.emit('end');
  const received = [];
  for await (const item of events) received.push(item);
  console.log(JSON.stringify([received,emitter.eventNames()]));
})().catch(err => { console.error(err); process.exitCode = 1; });
