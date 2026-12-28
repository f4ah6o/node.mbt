'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;

async function exercise(api, supplied) {
  const owned = api === 'method' || api === 'handle';
  const handle = owned ? await fsp.open('source', 'r') : null;
  const fd = api === 'fd' ? fs.openSync('source', 'r') : null;
  const first = Buffer.alloc(8, 65);
  const second = Buffer.alloc(8, 66);
  const input = { encoding: 'utf8', signal: new AbortController().signal };
  if (supplied) input.buffer = first;
  const calls = [];
  const options = new Proxy(input, {
    get(object, key) { calls.push(key); return object[key]; }
  });
  try {
    let pending;
    if (api === 'callback' || api === 'fd') {
      pending = new Promise((resolve, reject) => {
        fs.readFile(fd ?? 'source', options, (err, data) => err ? reject(err) : resolve(data));
      });
    } else if (api === 'method') pending = handle.readFile(options);
    else pending = fsp.readFile(handle ?? 'source', options);
    calls.push('returned');
    input.encoding = 'latin1';
    input.buffer = function(size) {
      calls.push('factory');
      assert.equal(this, options);
      assert.equal(size, 3);
      return second;
    };
    const result = await pending;
    const usesTarget = supplied || owned || api === 'fd';
    assert.equal(result, api === 'callback' || api === 'fd' ? 'aé' : 'a\u00c3\u00a9');
    assert.deepEqual(first, Buffer.alloc(8, 65));
    assert.equal(second.toString('hex'), usesTarget ? '61c3a94242424242' : '4242424242424242');
    assert.equal(calls.includes('factory'), usesTarget);
    console.log(api, supplied, calls.join(','));
  } finally {
    if (handle) await handle.close();
    if (fd !== null) fs.closeSync(fd);
  }
}

async function main() {
  fs.writeFileSync('source', 'aé');
  for (const api of ['callback', 'fd', 'promise', 'method', 'handle']) {
    for (const supplied of [true, false]) await exercise(api, supplied);
  }
  const options = { buffer: Buffer.alloc(8) };
  const small = fsp.readFile('source', options);
  options.buffer = Buffer.alloc(2);
  await assert.rejects(small, { code: 'ERR_INVALID_ARG_VALUE' });
  const current = {};
  const pending = fsp.readFile('source', current);
  current.signal = AbortSignal.abort('changed');
  await assert.rejects(pending, { code: 'ABORT_ERR', cause: 'changed' });

  for (const data of ['', 'contents']) {
    fs.writeFileSync('source', data);
    const handle = await fsp.open('source', 'r');
    try {
      await assert.rejects(handle.readFile('buffer'), { code: 'ERR_UNKNOWN_ENCODING' });
      assert.equal(await handle.readFile('utf8'), data);
    } finally {
      await handle.close();
    }
  }
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
