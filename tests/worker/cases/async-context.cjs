const { Worker } = require('worker_threads');
const { AsyncLocalStorage } = require('async_hooks');
const store = new AsyncLocalStorage();
const { port1, port2 } = store.run('channel', () => new MessageChannel());
const worker = store.run('worker', () => new Worker("require('worker_threads').parentPort.postMessage('done')", { eval: true }));
const result = {};
store.run('registration', () => {
  worker.on('message', () => { result.worker = store.getStore(); });
  port1.once('message', () => {
    result.channel = store.getStore();
    port1.close();
  });
});
port2.postMessage(1);
process.on('exit', () => console.log(result.channel, result.worker));
