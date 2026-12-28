'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

if (process.argv[2] !== 'child') {
  const result = spawnSync(process.execPath, ['--expose-internals', __filename, 'child'],
    { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /internal\/test\/binding: These APIs are for internal testing only/);
  process.stdout.write(result.stdout);
} else {
  run().catch(error => { console.error(error); process.exitCode = 1; });
}

async function run() {
  const binding = require('internal/test/binding').internalBinding('fs');
  const { getStatsFromBinding } = require('internal/fs/utils');
  const { fstat, writeFileUtf8, readFileUtf8 } = binding;
  const contents = 'a regular file';
  const calls = [];
  let zero = false;
  function convert(kind, stats) {
    const info = getStatsFromBinding(stats);
    assert.equal(info.isFile(), true);
    assert.equal(Number(info.size), contents.length);
    calls.push([kind, stats.constructor.name, stats.length]);
    if (zero) stats[8] = 0;
    return stats;
  }
  binding.writeFileUtf8 = function(...args) {
    calls.push(['write', ...args.slice(2)]);
    return writeFileUtf8.apply(this, args);
  };
  binding.readFileUtf8 = function(...args) {
    calls.push(['read', ...args.slice(1)]);
    return readFileUtf8.apply(this, args);
  };
  binding.fstat = function(...args) {
    const request = args[2];
    if (request === binding.kUsePromises) {
      return fstat.apply(this, args).then(stats => convert('promise', stats));
    }
    if (!request) return convert('sync', fstat.apply(this, args));
    const complete = request.oncomplete;
    request.oncomplete = function(err, stats) {
      complete.call(this, err, err ? undefined : convert('callback', stats));
    };
    return fstat.apply(this, args);
  };
  try {
    fs.writeFileSync('data', contents);
    assert.equal(fs.readFileSync('data', 'utf-8'), contents);
    const handle = await fs.promises.open('data');
    try {
      for (const bigint of [true, false]) {
        const expected = bigint ? BigInt(contents.length) : contents.length;
        assert.equal(fs.fstatSync(handle.fd, { bigint }).size, expected);
        const callbackResult = await new Promise((resolve, reject) => {
          fs.fstat(handle.fd, { bigint }, (err, value) => err ? reject(err) : resolve(value));
        });
        assert.equal(callbackResult.size, expected);
        assert.equal((await handle.stat({ bigint })).size, expected);
      }
      zero = true;
      for (const read of [
        opts => fs.readFileSync('data', opts),
        opts => new Promise((resolve, reject) => {
          fs.readFile('data', opts, (err, value) => err ? reject(err) : resolve(value));
        }),
        opts => fs.promises.readFile('data', opts),
        opts => handle.readFile(opts),
      ]) {
        const requests = calls.length;
        const sizes = [];
        const dest = Buffer.alloc(contents.length + 1, 33);
        const value = await read({ buffer(size) { sizes.push(size); return dest; } });
        assert.equal(calls.length, requests + 1);
        assert.deepEqual(sizes, [0]);
        assert.equal(value.buffer, dest.buffer);
        assert.equal(value.toString(), contents);
        assert.equal(dest.toString(), contents + '!');
      }
      console.log(JSON.stringify(calls));
    } finally {
      await handle.close();
    }
  } finally {
    Object.assign(binding, { fstat, writeFileUtf8, readFileUtf8 });
  }
  console.log('done');
}
