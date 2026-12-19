import { once } from 'node:events';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import { performance, PerformanceObserver, constants } from 'node:perf_hooks';

async function measure() {
  const { NODE_PERFORMANCE_GC_MAJOR: major, NODE_PERFORMANCE_GC_FLAGS_FORCED: forced } = constants;
  let stale = false;
  const removed = new PerformanceObserver(() => { stale = true; });
  removed.observe({ type: 'gc' });
  globalThis.gc();
  removed.disconnect();

  const entries = await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('no forced collection')), 5000);
    const observer = new PerformanceObserver((list, current) => {
      const found = list.getEntriesByName('gc', 'gc').filter(e => e.detail.flags & forced);
      if (!found.length) return;
      clearTimeout(deadline);
      current.disconnect();
      resolve(found);
    });
    observer.observe({ entryTypes: ['gc', 'mark'] });
    performance.mark('alive');
    globalThis.gc();
  });
  performance.clearMarks('alive');
  return [PerformanceObserver.supportedEntryTypes.includes('gc'), stale,
    entries.every(entry => entry.constructor.name === 'PerformanceNodeEntry' &&
      entry.entryType === 'gc' && entry.detail.kind === major && entry.detail.flags === forced &&
      entry.startTime >= 0 && entry.startTime <= performance.now() && entry.duration >= 0),
    Object.keys(entries[0].toJSON()), performance.getEntriesByType('gc').length];
}

const result = await measure();
if (isMainThread) {
  console.log(JSON.stringify(result));
  const worker = new Worker(new URL(import.meta.url));
  const exited = once(worker, 'exit');
  const [message] = await once(worker, 'message');
  console.log(JSON.stringify([message, await exited]));
} else parentPort.postMessage(result);
