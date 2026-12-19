import { appendFileSync } from 'node:fs';
import { isMainThread } from 'node:worker_threads';

// Application-level observation through a public event. Keep the packages
// and their actual CLI entry points unmodified.
if (isMainThread) {
  process.on('worker', () => appendFileSync('workers.log', 'start\n'));
}
