import { EventEmitter, once, on, getEventListeners, listenerCount } from 'node:events';
const log = value => console.log(JSON.stringify(value));

const emitter = new EventEmitter();
const removed = [];
emitter.on('removeListener', name => {
  removed.push(String(name));
  if (name === 'x') emitter.on('another', () => {});
});
emitter.on('x', () => {});
emitter.once(Symbol('y'), () => {});
emitter.removeAllListeners();
log([removed,emitter.eventNames(),emitter._eventsCount]);

for (const kind of ['once','on']) {
  const controller = new AbortController();
  const { signal } = controller;
  signal.addEventListener('abort', event => event.stopImmediatePropagation());
  const result = kind === 'once' ? once(emitter,'event',{signal}) : on(emitter,'event',{signal}).next();
  log([listenerCount(signal,'abort'),listenerCount(signal,'other')]);
  controller.abort('reason');
  emitter.emit('event','too late');
  try { log(await result); }
  catch (err) { log([kind, err.name, err.code, err.cause]); }
  log([emitter.eventNames(),getEventListeners(signal,'abort').length,listenerCount(signal,'abort')]);
}
const calls = [];
emitter.pause = () => calls.push('pause');
emitter.resume = () => calls.push('resume');
const iterator = on(emitter,'item',{ highWaterMark:3, lowWaterMark:2, close:['end'] });
const info = iterator[Symbol.for('nodejs.watermarkData')];
for (let i = 0; i < 5; i++) emitter.emit('item', i);
log([info.low, info.high, info.isPaused, info.size, calls]);
while (info.size) log([(await iterator.next()).value,info.isPaused,info.size,calls]);
const pending = [iterator.next(),iterator.next(),iterator.next()];
emitter.emit('item',6);
emitter.emit('end');
log(await Promise.all(pending));
await iterator[Symbol.asyncDispose]();
log(emitter.eventNames());
console.log('complete');
