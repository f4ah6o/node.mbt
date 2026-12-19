'use strict';
const path = require('node:path');
const fs = require('node:fs');
const Watchpack = require(path.join(process.argv[2], 'watchpack'));
const file = path.resolve('source.txt');
fs.writeFileSync(file, 'original');

const watcher = new Watchpack({ aggregateTimeout: 50 });
const timeout = setTimeout(() => {
  watcher.close();
  throw new Error('Watchpack did not report the edit');
}, 5000);
let ready = false, changed = false;
watcher.on('change', name => {
  if (ready && name === file) changed = true;
});
watcher.on('aggregated', (files, removed) => {
  if (!changed || !files.has(file)) return;
  console.log(path.basename(file), fs.readFileSync(file, 'utf8'), removed.has(file));
  clearTimeout(timeout);
  watcher.close();
  console.log('done');
});
watcher.once('ready', () => {
  ready = true;
  fs.writeFileSync(file, 'edited after ready');
});
watcher.watch({ files: [file] });
