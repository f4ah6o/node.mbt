'use strict';
const { createServer } = require('node:http');
const app = require('./routes.cjs');
const exercise = require('./wire.cjs');

exercise(createServer(app), process.argv[2]).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
