'use strict';
const assert = require('node:assert/strict');
const seen = [];
for (const value of [undefined, null, 1, [], {}, Symbol('symbol'), 1n, false]) {
  for (const args of [[value], ['notice', value], ['notice', 'test', value], ['notice', { type: value }]]) {
    try {
      process.emitWarning(...args);
      console.log('accepted');
    } catch (err) {
      console.log(err.name, err.code, err.message);
    }
  }
}
const event = Object.assign(new Error('example'), { name: 'Custom', code: 'TEST' });
process.on('warning', warning => seen.push([warning.name, warning.message, Object.keys(warning),
  warning.code, warning.detail, warning === event]));
process.emitWarning('regular');
process.emitWarning('notice', {type: 'Extra', detail: 'line 2'});
process.emitWarning(event);
process.noDeprecation = true;
process.emitWarning('silent', {type: 'DeprecationWarning'});
process.noDeprecation = false;
process.throwDeprecation = true;
process.once('uncaughtException', error => seen.push(['thrown', error.name, error.message]));
process.emitWarning('raised', 'DeprecationWarning');
process.throwDeprecation = false;
process.nextTick(() => seen.push(['tick']));
setImmediate(() => {
  // Recovery runs a pending immediate before resuming the interrupted
  // tick queue. The original trailing tick is still pending here.
  assert.deepEqual(seen.at(-1), ['thrown', 'DeprecationWarning', 'raised']);
  seen.push(['immediate']);
  const baseline = seen.length;
  assert.ok(seen.some(row => row[0] === 'thrown'));
  assert.ok(!seen.some(row => row[1] === 'silent'));
  process.removeAllListeners('warning');
  process.emitWarning('no listener');
  process.nextTick(() => {
    assert.equal(seen.length, baseline + 1);
    assert.deepEqual(seen.at(-1), ['tick']);
    console.log(JSON.stringify(seen));
  });
});
