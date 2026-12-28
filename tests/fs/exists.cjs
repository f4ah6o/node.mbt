'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { promisify } = require('node:util');

fs.writeFileSync('here', 'x');
// Capture the arguments rather than the runtime-specific PID in stderr.
const emitWarning = process.emitWarning;
const warnings = [];
try {
  process.emitWarning = (...args) => warnings.push(args);
  for (const value of ['here', 'missing', 'bad\0path', new URL('https://example.invalid/'),
    42, {}, null, undefined]) {
    console.log('sync', fs.existsSync(value), warnings.length);
  }
} finally {
  process.emitWarning = emitWarning;
}
console.log(JSON.stringify(warnings));
assert.equal(warnings.length, 1);
assert.equal(warnings[0][2], 'DEP0187');
assert.throws(() => new fs.Dir(), { code: 'ERR_MISSING_ARGS', name: 'TypeError' });

(async () => {
  for (const value of ['here', 'missing', 'bad\0path', {}, undefined]) {
    let returned = false;
    await new Promise(resolve => {
      const result = fs.exists(value, function(found) {
        console.log('callback', returned, found, arguments.length);
        resolve();
        return 'result';
      });
      console.log('return', result);
      returned = true;
    });
    console.log('promise', await promisify(fs.exists)(value));
  }
  console.log('done');
})().catch(error => { console.error(error); process.exitCode = 1; });
