'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const { watch } = fs;

// Drive the public child watcher callbacks directly to avoid relying on
// scheduler or inotify coalescing decisions.
for (const persistent of [true, false]) {
  const root = persistent ? 'tree' : 'unref';
  const events = [];
  let parent;
  fs.mkdirSync(root);
  fs.watch = (file, options, listener) => {
    const name = path.basename(file);
    events.push(['watch', name, options.persistent]);
    if (name === root) parent = listener;
    return {
      close() { events.push(['close', name]); },
      ref() { events.push(['ref', name]); },
      unref() { events.push(['unref', name]); }
    };
  };
  const watcher = watch(root, { persistent, recursive: true },
    (event, name) => events.push([event, name]));
  try {
    watcher.unref();
    watcher.unref();
    fs.mkdirSync(path.join(root, 'one'));
    parent('rename', null);
    watcher.ref();
    watcher.ref();
    fs.mkdirSync(path.join(root, 'two'));
    parent('rename', 'two');
    fs.rmdirSync(path.join(root, 'one'));
    parent('rename', 'one');
    watcher.unref();
  } finally {
    watcher.close();
    watcher.close();
    fs.watch = watch;
  }
  console.log(JSON.stringify(events));
}

// Losing a child between watch and scan must close only that stale child.
// A later notification for the replacement must install a fresh watcher.
fs.mkdirSync('race/leaf', { recursive: true });
const events = [];
let notify;
let first = true;
fs.watch = (file, options, listener) => {
  const name = path.basename(file);
  events.push(['watch', name]);
  if (name === 'race') notify = listener;
  else if (first) {
    fs.rmdirSync(file);
    first = false;
  }
  return { close() { events.push(['close', name]); } };
};
try {
  const watcher = watch('race', { recursive: true }, (event, name) => events.push([event, name]));
  try {
    assert.equal(first, false);
    fs.mkdirSync('race/leaf');
    notify('rename', null);
  } finally {
    watcher.close();
  }
} finally {
  fs.watch = watch;
}
console.log(JSON.stringify(events));
console.log('done');
