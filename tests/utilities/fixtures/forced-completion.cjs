'use strict';
const { test, after } = require('node:test');
test('finalized before idle', t => {
  setTimeout(() => { throw new Error('force exit did not run'); }, 500);
  t.assert.ok(true);
});
after(() => console.log('cleaned up'));
