'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

fs.mkdirSync('work');
fs.writeFileSync('work/item', 'data');
const fields = ['exclude', 'cwd', 'followSymlinks', 'maxDepth', 'withFileTypes'];
function observe(log, extra) {
  return new Proxy({ cwd: pathToFileURL('work'), ...extra }, {
    get(target, key) {
      log.push(key);
      return target[key];
    },
  });
}

async function main() {
  let called = 0;
  for (const [pattern, options, code] of [
    [null, {}, 'ERR_INVALID_ARG_TYPE'],
    [['a', 12], {}, 'ERR_INVALID_ARG_TYPE'],
    ['*', { followSymlinks: 1 }, 'ERR_INVALID_ARG_TYPE'],
    ['*', { exclude: [false] }, 'ERR_INVALID_ARG_TYPE'],
    ['*', { maxDepth: -1 }, 'ERR_OUT_OF_RANGE'],
    ['*', { maxDepth: NaN }, 'ERR_OUT_OF_RANGE'],
    ['*', { cwd: new URL('data:,x'), followSymlinks: 1 }, 'ERR_INVALID_URL_SCHEME'],
  ]) {
    const check = error => {
      assert.equal(error.code, code);
      console.log(String(error));
      return true;
    };
    const log = [];
    assert.throws(() => fs.globSync(pattern, observe(log, options)), check);
    assert.deepEqual(log, fields);
    log.length = 0;
    assert.throws(() => fs.glob(pattern, observe(log, options), () => called++), check);
    assert.deepEqual(log, fields);
    log.length = 0;
    const iterator = fs.promises.glob(pattern, observe(log, options));
    assert.deepEqual(log, []);
    await assert.rejects(iterator.next(), check);
    assert.deepEqual(log, fields);
  }

  const events = [];
  await new Promise(resolve => {
    fs.glob([], observe(events), function(error, files) {
      events.push('callback');
      assert.equal(this, undefined);
      assert.equal(arguments.length, 2);
      assert.ifError(error);
      assert.deepEqual(files, []);
      resolve();
    });
    events.push('returned');
    queueMicrotask(() => {
      events.push('first');
      queueMicrotask(() => events.push('second'));
    });
  });
  assert.deepEqual(events, [...fields, 'returned', 'first', 'callback', 'second']);
  assert.deepEqual(fs.globSync('*', { cwd: 'work\0' }), []);
  await new Promise(resolve => {
    let returned = false;
    fs.glob('*', { cwd: 1 }, function(error) {
      assert.equal(returned, true);
      assert.equal(arguments.length, 1);
      assert.equal(error.code, 'ERR_INVALID_ARG_TYPE');
      console.log(String(error));
      resolve();
    });
    returned = true;
  });
  assert.equal(called, 0);
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
