'use strict';
const { run } = require('node:test');
const { spec } = require('node:test/reporters');
const stream = run({
  files: [require.resolve('./fixtures/global-checks.cjs')],
  globalSetupPath: require.resolve('./fixtures/global-hooks.mjs'),
  isolation: 'none'
});
let report = '';
stream.compose(spec)
  .on('error', error => { throw error; })
  .on('data', chunk => { report += chunk; })
  .on('end', () => {
    const counts = /\bpass \d+\nℹ fail \d+/.exec(report);
    if (!counts) throw new Error('Report omitted test counts');
    console.log(counts[0], 'report ended', globalThis.fixtureState);
  });
