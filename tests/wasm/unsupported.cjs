'use strict';

const fs = require('node:fs');
const assert = require('node:assert/strict');
const operation = process.argv[2];
const input = fs.readFileSync(operation + '.wasm');
const mod = new WebAssembly.Module(input);
const { exports: api } = new WebAssembly.Instance(mod);
const result = api[operation]();
assert.equal(result, operation === 'wait' ? 2 : 0);
console.log(operation, result);
