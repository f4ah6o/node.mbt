'use strict';
const { createServer } = require('node:http');
const app = require('./routes.cjs');
const exercise = require('./wire.cjs');

exercise(createServer(app)).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
