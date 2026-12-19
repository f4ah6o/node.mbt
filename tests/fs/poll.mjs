import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';

const file = 'watched.js';
fs.writeFileSync(file, 'let count = 0;');
const url = pathToFileURL(file);
const first = () => {};
const second = () => {};
for (const persistent of [true, false]) {
  const watcher = fs.watchFile(file, { persistent, interval: 500 }, first);
  const levels = [];
  function snapshot() {
    const types = process.getActiveResourcesInfo().filter(type => type === 'StatWatcher');
    const handles = process._getActiveHandles().filter(value => value === watcher);
    assert.equal(types.length, handles.length);
    levels.push([watcher.listenerCount('change'), handles.length]);
  }
  snapshot();
  assert.equal(watcher, fs.watchFile(url, second));
  snapshot();
  for (const method of ['unref', 'unref', 'unref', 'ref', 'ref', 'ref', 'unref']) {
    assert.equal(watcher[method](), watcher);
    snapshot();
  }
  fs.unwatchFile(file, () => {});
  snapshot();
  fs.unwatchFile(file, first);
  snapshot();
  watcher.ref();
  snapshot();
  watcher.unref();
  snapshot();
  const stopped = once(watcher, 'stop');
  fs.unwatchFile(url, second);
  await stopped;
  snapshot();
  watcher.ref();
  snapshot();
  console.log(persistent, JSON.stringify(levels));
}
for (const bigint of [false, true]) {
  const target = 'session';
  const changes = [];
  const listener = (now, prev) => {
    changes.push([String(now.size), String(prev.size), now.nlink > 0, prev.nlink > 0]);
    assert.equal(typeof now.size, bigint ? 'bigint' : 'number');
    assert.equal(typeof prev.size, typeof now.size);
  };
  const watcher = fs.watchFile(target, { bigint, interval: 15 }, listener);
  async function observe(change) {
    const next = once(watcher, 'change');
    if (change === null) fs.unlinkSync(target);
    else if (change !== undefined) {
      fs.writeFileSync('next', change);
      fs.renameSync('next', target);
    }
    await next;
  }
  try {
    await observe();
    await observe('abc');
    await observe('defgh');
    await observe(null);
    await observe('x');
  } finally {
    fs.unwatchFile(target);
    if (fs.existsSync(target)) fs.unlinkSync(target);
  }
  console.log(bigint, JSON.stringify(changes));
}
console.log('done');
