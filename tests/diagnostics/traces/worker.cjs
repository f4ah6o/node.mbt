'use strict';
const { Worker } = require('node:worker_threads');
new Worker("require('node:trace_events')", { eval: true })
  .on('error', error => console.log(JSON.stringify([error.name, error.code, error.message])));
