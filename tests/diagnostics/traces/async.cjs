'use strict';
const { AsyncResource } = require('node:async_hooks');
require('trace_events').createTracing({ categories: ['node.async_hooks'] }).enable();
const resource = new AsyncResource('trace-fixture');
resource.runInAsyncScope(() => {
  setTimeout(() => console.log('timer ran'), 5);
});
resource.emitDestroy();
