const wt = require('node:worker_threads');
console.log(wt.isMainThread, wt.isInternalThread, wt.parentPort, wt.workerData, wt.threadId);
wt.setEnvironmentData('setting', { key: 'initial' });
const worker = new wt.Worker(`
  const wt = require('node:worker_threads');
  const config = wt.getEnvironmentData('setting');
  config.key += '-child';
  wt.parentPort.postMessage([
    wt.isMainThread, wt.isInternalThread, wt.threadId > 0, wt.threadName, wt.workerData,
    process.argv.slice(1), process.execArgv, process.env.TEST_VALUE, config.key,
  ]);
  wt.parentPort.once('message', value => {
    process.nextTick(() => wt.parentPort.postMessage('reply:' + value));
    setTimeout(() => wt.parentPort.postMessage('timer'), 5);
  });
`, {
  eval: true, name: 'calc', argv: ['β', 'arg with spaces'], workerData: [2, 'ok'],
  env: { TEST_VALUE: 'isolated' },
});
wt.getEnvironmentData('setting').key = 'changed';
worker.postMessage('hello');
worker.on('online', () => console.log('online', worker.threadId > 0, worker.threadName));
worker.on('message', x => console.log(JSON.stringify(x)));
worker.on('exit', async code => {
  console.log('exit', code, worker.threadId, worker.threadName, await worker.terminate());
  console.log(wt.getEnvironmentData('setting').key, process.env.TEST_VALUE);
});
