const domain = require('node:domain');
const assert = require('node:assert/strict');
const cause = Error('unhandled in domain');
process.on('unhandledRejection', () => { throw Error('unexpected process event'); });
process.on('uncaughtException', (error, origin) => {
  assert.equal(error, cause);
  console.log(error.message, origin);
});
domain.create().run(() => Promise.reject(cause));
