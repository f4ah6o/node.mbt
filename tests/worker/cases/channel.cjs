const { MessageChannel, MessagePort, receiveMessageOnPort } = require('node:worker_threads');
const { port1: a, port2: b } = new MessageChannel();
console.log(MessageChannel === global.MessageChannel, b instanceof MessagePort, b instanceof EventTarget);
console.log('start', b.hasRef(), a.postMessage('first'), a.postMessage('second'));
console.log('sync', receiveMessageOnPort(b).message, receiveMessageOnPort(b).message, receiveMessageOnPort(b));
const log = [];
function data(x) {
  log.push(x);
  process.nextTick(() => log.push('tick'));
  Promise.resolve().then(() => log.push('promise'));
  if (x === 2) {
    b.off('message', data);
    b.onmessage = null;
    console.log('remaining', b.hasRef(), b.listenerCount('message'));
    b.close();
  }
}
b.on('message', data);
console.log('listen', b.hasRef());
b.unref();
console.log('unref', b.hasRef());
b.ref();
b.onmessage = event => log.push(event instanceof MessageEvent, event.data, event.target === b);
a.postMessage(1);
a.postMessage(2);
process.on('exit', () => console.log(JSON.stringify(log)));
