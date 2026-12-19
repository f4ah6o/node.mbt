const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const fs = require('node:fs/promises');
if (isMainThread) {
  const jobs = Array.from({ length: 4 }, (_, i) => new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: i, argv: ['entry'] });
    let result;
    worker.on('message', value => { result = value; });
    worker.on('error', reject);
    worker.on('exit', code => resolve([code, result]));
  }));
  Promise.all(jobs).then(results => console.log(JSON.stringify(results)));
} else {
  const filename = 'worker-' + workerData + '.bin';
  fs.writeFile(filename, Buffer.from([workerData, 255, 127, 0]))
    .then(() => fs.readFile(filename))
    .then(data => parentPort.postMessage([data.toString('hex'), process.argv[1] === __filename,
                                          process.argv[2], require.main === module]));
}
