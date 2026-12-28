'use strict';

const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

const warnings = [];
process.on('warning', ({ name, code, message }) => { warnings.push(name); console.log(name, code, message); });
for (const value of [0, undefined, 0.5, 1.25, -3, -5, NaN, 'invalid', 2 ** 31, Infinity]) {
  const timer = setInterval(() => assert.fail('cancelled timer'), value);
  console.log(String(value), timer._idleTimeout, timer._repeat);
  clearInterval(timer);
}
Promise.all([delay(NaN), delay(-1)]).then(() => {
  assert.deepEqual(warnings, ['TimeoutNegativeWarning', 'TimeoutNaNWarning',
    'TimeoutOverflowWarning', 'TimeoutOverflowWarning']);
  console.log('finished');
});
