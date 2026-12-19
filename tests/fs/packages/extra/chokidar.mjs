import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const installed = createRequire(path.resolve(process.argv[2], '..', 'package.json'));
const { watch } = await import(pathToFileURL(installed.resolve('chokidar')).href);
const root = 'input';
const dir = path.join(root, 'inner');
fs.mkdirSync(dir, { recursive: true });
const initial = path.join(dir, 'existing');
fs.writeFileSync(initial, 'initial');
const watcher = watch(root, { ignoreInitial: true, atomic: false, usePolling: false });
function waitFor(event, file) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => stop(new Error('timeout waiting for ' + event)), 4000);
    function listener(name) {
      if (file === undefined || path.resolve(name) === path.resolve(file)) stop();
    }
    function stop(error) {
      clearTimeout(timer);
      watcher.off('error', stop);
      watcher.off(event, listener);
      if (error) reject(error);
      else resolve();
    }
    watcher.on('error', stop);
    watcher.on(event, listener);
  });
}
try {
  await waitFor('ready');
  const list = Object.entries(watcher.getWatched()).find(([key]) => path.resolve(key) === path.resolve(dir));
  assert.ok(list?.[1].includes('existing'));
  const added = path.join(dir, 'added');
  for (const [event, file, fn] of [
    ['change', initial, () => fs.appendFileSync(initial, '-changed')],
    ['add', added, () => fs.writeFileSync(added, 'added')],
    ['unlink', added, () => fs.unlinkSync(added)],
  ]) {
    const observed = waitFor(event, file);
    fn();
    await observed;
    console.log(event, path.relative(root, file));
  }
} finally { await watcher.close(); }
console.log('done');
