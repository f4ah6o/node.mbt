const { Worker, isMainThread, parentPort, SHARE_ENV, workerData } = require('worker_threads');
if (isMainThread) {
  const env = process.env;
  env.DUMMY_CAPTURED = false;
  const workers = Array.from({ length: 4 }, (_, i) =>
    new Worker(__filename, { workerData: i, env: SHARE_ENV }));
  env.DUMMY_CAPTURED = 123;
  let done = 0;
  const results = [];
  workers.forEach((worker, i) => {
    worker.on('message', result => { results[i] = result; });
    worker.on('exit', code => {
      if (code) throw new Error('worker stopped');
      if (++done === workers.length) {
        console.log(JSON.stringify(results));
        console.log(Object.keys(process.env).filter(x => x.startsWith('DUMMY_WORKER')).sort().join(','));
        console.log(env.DUMMY_WORKER_2, typeof env.DUMMY_WORKER_2, 'DUMMY_TMP' in env);
      }
    });
    worker.postMessage('begin');
  });
} else {
  parentPort.once('message', () => {
    process.env['DUMMY_WORKER_' + workerData] = workerData;
    if (workerData === 1) {
      process.env.DUMMY_TMP = true;
      delete process.env.DUMMY_TMP;
    }
    parentPort.postMessage([process.env.DUMMY_CAPTURED, typeof process.env.DUMMY_CAPTURED]);
  });
}
