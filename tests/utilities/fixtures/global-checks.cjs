'use strict';
const { test, before, after } = require('node:test');
console.log('file loaded', globalThis.fixtureState);
before(() => console.log('before'));
test('global state', t => {
  t.assert.strictEqual(globalThis.fixtureState, 'setup');
  t.runOnly(false);
  console.log('worker', t.workerId);
});
after(() => {
  globalThis.fixtureState = 'after';
  console.log('after');
});
