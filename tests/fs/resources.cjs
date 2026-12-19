'use strict';
const fs = require('node:fs');
const immediate = () => new Promise(resolve => setImmediate(resolve));
const delay = () => new Promise(resolve => setTimeout(resolve, 10));
const output = [];
function snapshot(stage, watcher) {
  const handles = process._getActiveHandles()
    .filter(handle => /^(FSWatcher|StatWatcher)$/.test(handle.constructor.name));
  const labels = process.getActiveResourcesInfo().filter(name => /^(FS|Stat|FileHandle)/.test(name));
  const requests = process._getActiveRequests().filter(req => /^(FS|FileHandle)/.test(req.constructor.name));
  output.push([
    stage, labels, handles.map(item => [item.constructor.name, item === watcher]),
    new Set(handles).size, requests.map(req => [
      req.constructor.name, Object.keys(req), req.promise instanceof Promise,
    ]),
  ]);
}
async function check(name, start) {
  const task = start();
  snapshot(name + ' pending');
  const value = await task;
  snapshot(name + ' settled');
  await immediate();
  snapshot(name + ' drained');
  return value;
}
async function main() {
  fs.mkdirSync('tree/sub', { recursive: true });
  fs.writeFileSync('tree/file', 'data');
  fs.symlinkSync('file', 'tree/link');
  for (const mode of ['file', 'poll', 'recursive']) {
    const watcher = mode === 'poll' ? fs.watchFile('tree/file', () => {}) :
      fs.watch('tree', { recursive: mode === 'recursive' });
    snapshot(mode, watcher);
    watcher.unref();
    snapshot('unref', watcher);
    watcher.ref();
    snapshot('ref', watcher);
    if (mode === 'poll') fs.unwatchFile('tree/file');
    else watcher.close();
    snapshot('close', watcher);
    await immediate();
    snapshot('check', watcher);
    await delay();
    snapshot('drained', watcher);
  }
  await check('callback', () => new Promise(resolve => fs.stat('tree/file', resolve)));
  await check('promise', () => fs.promises.stat('tree/file'));
  await check('whole', () => fs.promises.readFile('tree/file'));
  const handle = await check('open', () => fs.promises.open('tree/file'));
  await check('close', () => handle.close());
  console.log(output.map(row => JSON.stringify(row)).join('\n'));
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
