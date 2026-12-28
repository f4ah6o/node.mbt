'use strict';

const domain = require('node:domain');
const owner = domain.create();
const log = name => console.log(name, process.domain === null ? 'null' :
  process.domain === undefined ? 'empty' : 'entered');

owner.on('error', error => log(error.message));
setImmediate(() => {
  log('first');
  process.nextTick(() => log('first tick'));
});
setImmediate(() => owner.run(() => {
  log('callback');
  process.nextTick(() => log('tick'));
  queueMicrotask(() => log('microtask'));
  throw new Error('handled');
}));
setImmediate(() => {
  log('resume');
  process.nextTick(() => log('resumed tick'));
  queueMicrotask(() => log('resumed microtask'));
});
setImmediate(() => log('last'));
