'use strict';
const { Transform } = require('node:stream');
const counts = {};
module.exports = new Transform({
  writableObjectMode: true,
  transform({ type }, encoding, callback) {
    counts[type] = (counts[type] || 0) + 1;
    callback();
  },
  flush(callback) {
    this.push(JSON.stringify(counts) + '\n');
    callback();
  }
});
