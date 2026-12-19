'use strict';
const fs = require('node:fs');
const trace = require('node:trace_events').createTracing({ categories: ['node.fs.sync'] });
trace.enable();
for (let i = 0; i < 500; i++) fs.statSync('.');
process.on('exit', () => fs.statSync('.'));
process.exit(7);
