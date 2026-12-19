import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const installed = createRequire(path.resolve(process.argv[2], '..', 'package.json'));
const { watch } = await import(pathToFileURL(installed.resolve('chokidar')).href);

function event(watcher, type, target) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('timeout: ' + type + ' ' + target)), 4500);
    function receive(name) {
      if (!target || path.resolve(name) === target) finish();
    }
    function finish(error) {
      clearTimeout(timer);
      watcher.off('error', finish);
      watcher.off(type, receive);
      if (error) reject(error);
      else resolve();
    }
    watcher.on(type, receive);
    watcher.on('error', finish);
  });
}
for (const backend of ['native-recursive', 'polling']) {
  const root = path.resolve(backend);
  const folder = path.join(root, 'nested');
  const file = path.join(folder, 'app.js');
  const staging = path.resolve('staging');
  fs.mkdirSync(root);
  fs.mkdirSync(staging);
  fs.writeFileSync(path.join(staging, 'app.js'), 'initial');
  const options = {
    backend, pollingInterval: 30, ignoreInitial: true, atomic: false,
    awaitWriteFinish: { stabilityThreshold: 80, pollInterval: 20 },
  };
  const build = watch(root, options);
  const preview = watch(root, { ...options, persistent: false });
  async function change(watchers, type, target, act) {
    const pending = Promise.all(watchers.map(w => event(w, type, target)));
    act();
    await pending;
    console.log(backend, type, path.relative(root, target), watchers.length);
  }
  try {
    await Promise.all([event(build, 'ready'), event(preview, 'ready')]);
    await change([build, preview], 'add', file, () => fs.renameSync(staging, folder));
    await change([build, preview], 'change', file, () => {
      fs.writeFileSync(file, 'part');
      fs.appendFileSync(file, ' two');
    });
    assert.equal(fs.readFileSync(file, 'utf8'), 'part two');
    await build.close();
    await change([preview], 'unlinkDir', folder, () => fs.rmSync(folder, { recursive: true }));
    await change([preview], 'addDir', folder, () => fs.mkdirSync(folder));
    const rebuilt = path.join(folder, 'rebuilt.js');
    await change([preview], 'add', rebuilt, () => fs.writeFileSync(rebuilt, 'rebuilt'));
    assert.equal(fs.readFileSync(rebuilt, 'utf8'), 'rebuilt');
  } finally {
    await Promise.all([build.close(), preview.close()]);
  }
}
console.log('done');
