'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');

fs.mkdirSync('source/child', { recursive: true });
fs.writeFileSync('source/child/item', 'original');
const time = new Date('2001-02-03T04:05:06.000Z');
for (const path of ['source', 'source/child']) fs.utimesSync(path, time, time);

async function check(api, merge, failure) {
  if (merge) fs.mkdirSync('out/child', { recursive: true });
  const error = new Error('filter failed');
  const options = {
    recursive: true,
    preserveTimestamps: true,
    filter(from) {
      if (from.endsWith('/' + failure)) throw error;
      return true;
    },
  };
  let caught;
  try {
    if (api === 'sync') fs.cpSync('source', 'out', options);
    else if (api === 'promise') await fs.promises.cp('source', 'out', options);
    else await new Promise((resolve, reject) => {
      fs.cp('source', 'out', options, error => error ? reject(error) : resolve());
    });
  } catch (cause) { caught = cause; }
  assert.equal(caught, error);
  assert.equal(fs.existsSync('out/child/item'), false);
  const stamped = file => fs.statSync(file).mtimeMs === time.getTime();
  assert.equal(stamped('out'), api === 'sync');
  if (merge || failure === 'item') {
    assert.equal(stamped('out/child'), api === 'sync' && failure === 'item');
  } else assert.equal(fs.existsSync('out/child'), false);
  console.log(api, merge, failure, stamped('out'));
  fs.rmSync('out', { recursive: true });
}

(async () => {
  for (const api of ['sync', 'callback', 'promise']) {
    for (const merge of [true, false]) {
      for (const failure of ['child', 'item']) await check(api, merge, failure);
    }
  }
  console.log('done');
})().catch(error => { console.error(error); process.exitCode = 1; });
