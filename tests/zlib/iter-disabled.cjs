'use strict';
const assert = require('node:assert/strict');
const { open } = require('node:fs/promises');
const { builtinModules } = require('node:module');
for (const id of ['stream/iter', 'zlib/iter']) {
  assert.equal(builtinModules.includes(id), false);
  assert.throws(() => require(id), { code: 'MODULE_NOT_FOUND' });
  assert.throws(() => require('node:' + id), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' });
}
(async () => {
  const file = await open(__filename);
  for (const key of ['writer', 'pull', 'pullSync']) assert.equal(key in file, false);
  await file.close();
  console.log('done');
})().catch(error => { console.error(error); process.exitCode = 1; });
