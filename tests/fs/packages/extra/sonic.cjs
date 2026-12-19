'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const installed = require('node:module').createRequire(path.resolve(process.argv[2], '..', 'package.json'));
const SonicBoom = installed('sonic-boom');

async function check(sync, contentMode) {
  const dir = `logs/${sync ? 'sync' : 'async'}-${contentMode}`;
  const dest = path.join(dir, 'current.log');
  const previous = path.join(dir, 'previous.log');
  const log = new SonicBoom({ dest, sync, mkdir: true, minLength: 256, fsync: true, contentMode });
  await once(log, 'ready');
  const encode = text => contentMode === 'buffer' ? Buffer.from(text) : text;
  log.write(encode('first\n'));
  log.write(encode('続き\n'));
  if (sync) log.flushSync();
  else await new Promise((resolve, reject) => log.flush(error => error ? reject(error) : resolve()));
  fs.renameSync(dest, previous);
  const ready = once(log, 'ready');
  log.reopen();
  await ready;
  log.write(encode('after rotate\n'));
  const closed = once(log, 'close');
  log.end();
  await closed;
  const values = [fs.readFileSync(previous, 'utf8'), fs.readFileSync(dest, 'utf8')];
  assert.deepEqual(values, ['first\n続き\n', 'after rotate\n']);
  console.log(JSON.stringify([sync, contentMode, values]));
}

async function main() {
  for (const sync of [false, true]) {
    for (const contentMode of ['utf8', 'buffer']) await check(sync, contentMode);
  }
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
