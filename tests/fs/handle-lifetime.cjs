'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

// Every forced collection runs in a separate process with an explicit
// uncaughtException handler. Never rely on a GC at process exit.
if (!process.argv[2]) {
  for (const mode of ['abandon', 'closed', 'detached', 'binding']) {
    const child = spawnSync(process.execPath,
      ['--expose-gc', '--no-warnings', '--expose-internals', __filename, mode],
      { encoding: 'utf8', timeout: 5000 });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stderr, '');
    process.stdout.write(child.stdout);
  }
  console.log('done');
} else {
  run(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1; });
}

async function run(mode) {
  const { internalBinding } = require('internal/test/binding');
  const binding = internalBinding('fs');
  const uv = internalBinding('uv');
  const events = [];
  const errors = [];
  let fd, close;
  fs.writeFileSync('fixture', 'abc');
  async function acquire() {
    const file = await fs.promises.open('fixture');
    fd = file.fd;
    if (mode === 'closed') fs.closeSync(fd);
    if (mode === 'detached') close = file.close;
  }
  if (mode === 'binding') {
    const context = {};
    const result = binding.openFileHandle('missing', 0, 0o666, undefined, context);
    assert.equal(result, undefined);
    assert.equal(context.errno, uv.UV_ENOENT);
    assert.equal(context.syscall, 'open');
    const direct = binding.openFileHandle('fixture', 0, 0o666, undefined, {});
    const promised = await binding.openFileHandle('fixture', 0, 0o666, binding.kUsePromises);
    const callback = await new Promise((resolve, reject) => {
      const request = new binding.FSReqCallback();
      request.oncomplete = (err, file) => err ? reject(err) : resolve(file);
      binding.openFileHandle('fixture', 0, 0o666, request);
    });
    for (const file of [direct, promised, callback]) {
      assert.equal(fs.fstatSync(file.fd).size, 3);
      assert.equal(typeof file.getAsyncId(), 'number');
      if (file === direct) file.closeSync();
      else await file.close();
      assert.equal(file.fd, uv.UV_EINVAL);
    }
    console.log(mode, 'closed');
    return;
  }
  await acquire();
  process.on('uncaughtException', err => {
    errors.push(err);
    events.push(err.code);
  });
  await new Promise(resolve => setImmediate(() => {
    events.push('before');
    process.nextTick(() => events.push('tick'));
    Promise.resolve().then(() => events.push('promise'));
    setImmediate(() => events.push('immediate'));
    global.gc();
    events.push('after');
    setImmediate(() => setImmediate(resolve));
  }));
  if (mode === 'detached') {
    assert.equal(errors.length, 0);
    assert.equal(fs.fstatSync(fd).size, 3);
    await close();
  } else {
    assert.equal(errors.length, 1);
    const [error] = errors;
    assert.equal(error.code, mode === 'closed' ? 'EBADF' : 'ERR_INVALID_STATE');
    assert.ok(error.message.includes(' (fixture)'));
    assert.ok(error.message.includes(String(fd)));
    if (mode === 'closed') assert.equal(error.syscall, 'close');
  }
  assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
  console.log(mode, events.join(','));
}
