import { performance, PerformanceObserver, PerformanceMark, PerformanceEntry, timerify } from 'node:perf_hooks';

const observed = new Promise(resolve => {
  const observer = new PerformanceObserver((list, current) => {
    current.disconnect();
    resolve(list.getEntries().map(entry => entry.toJSON()));
  });
  observer.observe({ entryTypes: ['measure', 'mark'] });
});
const detail = { values: [1, 2] };
const first = performance.mark('start', { startTime: 2, detail });
detail.values.push(3);
performance.mark('stop', { startTime: 7 });
performance.measure('round', { start: 'start', end: 'stop', detail: 'sample' });
console.log(first instanceof PerformanceMark, JSON.stringify(first.detail));
console.log(JSON.stringify(await observed));
performance.clearMarks();
performance.clearMeasures('round');
console.log(performance.getEntries().length);
try { performance.measure('round', 'missing'); }
catch (error) { console.log(error.name, error.message); }

const seen = new Promise(resolve => {
  const observer = new PerformanceObserver((list, current) => {
    current.disconnect();
    resolve(list.getEntriesByType('function'));
  });
  observer.observe({ type: 'function' });
});
const input = { quantity: 6 };
console.log(timerify(function multiply(object, by) { return object.quantity * by; })(input, 7));
const [entry] = await seen;
console.log(JSON.stringify([entry.name, entry.constructor.name, entry instanceof PerformanceEntry,
  Object.prototype.toString.call(entry), entry[0] === input, entry.detail[0] === input,
  entry.detail === entry.toJSON().detail, Object.keys(entry.toJSON()), entry.detail,
  performance.getEntriesByType('function').length]));
