const { Worker, resourceLimits, isMainThread, parentPort } = require('node:worker_threads');
const requested = { maxYoungGenerationSizeMb: 8, maxOldGenerationSizeMb: 64, stackSizeMb: 2 };
const visible = limits => Object.keys(requested).map(key => limits[key]).join(',');
if (isMainThread) {
  const worker = new Worker(__filename, { resourceLimits: requested });
  console.log('parent', visible(worker.resourceLimits), Object.keys(resourceLimits).length);
  worker.once('message', result => console.log('child', ...result));
  worker.once('exit', code => {
    console.log('exit', code, Object.keys(worker.resourceLimits).length);
    process.exitCode = code;
  });
} else {
  const data = new Uint8Array(1024 * 1024);
  data.fill(9);
  parentPort.postMessage([visible(resourceLimits), data.length, data[data.length - 1]]);
}
