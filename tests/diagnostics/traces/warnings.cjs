'use strict';
const { createTracing } = require('node:trace_events');
process.on('warning', error => console.log(error.name, error.message));
const tracers = Array.from({ length: 12 }, () => createTracing({ categories: ['fixture'] }));
for (const item of tracers) item.enable();
for (const item of tracers) item.disable();
