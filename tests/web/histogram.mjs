import { createHistogram, importHistogram, timerify, performance } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';

const observations = createHistogram({ highest: 1000000, halfLife: 2, threshold: 30 });
for (const n of [0, 1, 2n, 7, 64, 2048, 4096, 65537]) observations.record(n);
observations.recordCorrected(96, 20);
observations.record(1000001);
const raw = observations.export();
const snapshot = observations.snapshot();
const imported = importHistogram(raw);
console.log(Buffer.from(raw).toString('hex'));
console.log(observations.count, observations.exceeds, imported.count, imported.min, imported.max);
console.log(JSON.stringify([...imported.percentilesAt([50, 90, 99, 100])]));
console.log(snapshot.ksTest(imported), snapshot.cdf(50), imported.countAt(7), imported.ewmaMean > 0);
imported.reset();
console.log(imported.resetCount, imported.count, snapshot.count);
const elapsed = createHistogram();
timerify(() => 42, { histogram: elapsed })();
await performance.timerify(async () => 42, { histogram: elapsed })();
console.log(elapsed.count, elapsed.maxBigInt >= elapsed.minBigInt);

const shared = createHistogram();
shared.record(0);
const tasks = [1, 2].map(async value => {
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { histogram, value } = workerData;
    for (let i = 0; i < 100; i++) histogram.record(value);
    parentPort.postMessage(histogram);
  `, { eval: true, workerData: { histogram: shared, value } });
  const [[received], [code]] = await Promise.all([once(worker, 'message'), once(worker, 'exit')]);
  if (code !== 0) throw new Error('worker failed');
  return received;
});
const results = await Promise.all(tasks);
results[0].record(3);
console.log(shared.count, shared.countAt(1), shared.countAt(2), results[1].max);
