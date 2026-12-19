'use strict';
const { run } = require('node:test');
const result = run({
  globalSetupPath: require.resolve('./fixtures/global-hooks.mjs'),
  files: [require.resolve('./fixtures/global-checks.cjs')],
  isolation: 'none',
  setup() { console.log('stream ready', globalThis.fixtureState); }
});
result.on('test:pass', data => console.log('pass', data.name));
result.on('test:fail', data => { throw data.details.error; });
result.on('test:summary', data => console.log('summary', data.success));
result.on('end', () => console.log('end', globalThis.fixtureState));
result.resume();
