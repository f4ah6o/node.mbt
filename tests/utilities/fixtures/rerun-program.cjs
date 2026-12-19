'use strict';
const { run } = require('node:test');
const stream = run({
  files: [require.resolve('./rerun.cjs')],
  isolation: 'none',
  rerunFailuresFilePath: process.argv[2]
});
for (const name of ['test:pass', 'test:fail']) {
  stream.on(name, ({ name: title, details }) => {
    console.log(name, title, details.attempt, details.passed_on_attempt);
  });
}
stream.on('test:summary', data => console.log('summary', data.success));
stream.on('error', error => { throw error; });
stream.resume();
