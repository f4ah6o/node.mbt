'use strict';
const Module = require('node:module');
const original = Module.runMain;
console.log(original.name, original.length);
Module.runMain = function (entry) {
  console.log('main', this === Module, arguments.length, entry === process.argv[1]);
  const result = original.call(this, entry);
  console.log('after', typeof result);
  return result;
};
