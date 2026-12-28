'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');

if (process.argv[2] !== 'child') {
  const child = spawn(process.execPath,
    ['--expose-internals', '--no-warnings', __filename, 'child'], {
      env: { LANG: 'C.UTF-8', TZ: 'UTC', PATH: '/nonexistent', UV_THREADPOOL_SIZE: '1' },
      stdio: ['pipe', 'pipe', 'pipe']
    });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdout.once('data', () => child.stdin.end('x'));
  child.stdout.on('data', chunk => process.stdout.write(chunk));
  child.on('close', status => {
    assert.equal(status, 0, stderr);
    assert.equal(stderr, '');
    console.log('done');
  });
} else {
  run().catch(error => { console.error(error); process.exitCode = 1; });
}

async function run() {
  const { internalBinding } = require('internal/test/binding');
  const binding = internalBinding('fs');
  const uv = internalBinding('uv');
  fs.writeFileSync('item', 'test');
  const fd = fs.openSync('item', 'r');
  // Occupy the only worker with a real read. The parent sends its byte
  // only after all three cancellation requests have been submitted.
  const read = new Promise((resolve, reject) => {
    fs.read(0, Buffer.alloc(1), 0, 1, null, (err, n) => err ? reject(err) : resolve(n));
  });
  const calls = [];
  function submit(op, cancel) {
    const index = calls.push(0) - 1;
    return new Promise(resolve => {
      const request = new binding.FSReqCallback(false);
      let synchronous = true;
      request.oncomplete = (error, stats) => {
        ++calls[index];
        assert.equal(synchronous, false);
        if (!cancel) {
          assert.ifError(error);
          assert.equal(stats[8], 4);
          return resolve('complete');
        }
        assert.equal(error.code, 'ECANCELED');
        assert.equal(error.errno, uv.UV_ECANCELED);
        resolve([error.name, error.code, error.syscall, error.path, error.message]);
      };
      binding[op](op === 'fstat' ? fd : 'item', false, request, true);
      if (cancel) assert.equal(request.cancel(), undefined);
      synchronous = false;
    });
  }
  try {
    const pending = ['stat', 'lstat', 'fstat'].map(op => submit(op, true));
    pending.push(submit('stat', false));
    console.log('ready');
    const results = await Promise.all([read, ...pending]);
    assert.equal(results[0], 1);
    assert.deepEqual(calls, [1, 1, 1, 1]);
    console.log(JSON.stringify(results));
  } finally {
    fs.closeSync(fd);
  }
}
