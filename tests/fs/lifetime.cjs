'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const assert = require('node:assert/strict');
const { once } = require('node:events');

async function* interrupted(reason, controller) {
  yield Buffer.from('first');
  if (controller) {
    controller.abort(reason);
    yield Buffer.from('discarded');
  } else throw reason;
}
async function run() {
  fs.writeFileSync('input', Buffer.alloc(31, 1));
  fs.mkdirSync('nested/child', { recursive: true });
  const reason = new Error('stop');
  const target = () => { throw reason; };
  // Enough iterations to expose even one leaked descriptor per operation
  // when this case runs under --fd-limit 64.
  for (let i = 0; i < 80; i++) {
    assert.throws(() => fs.readFileSync('input', { buffer: target }), error => error === reason);
    await assert.rejects(fsp.readFile('input', { buffer: target }), error => error === reason);
    const ctrl = new AbortController();
    const next = fsp.watch('nested', { recursive: true, signal: ctrl.signal }).next();
    const interruptedRead = fsp.readFile('input', { signal: ctrl.signal });
    ctrl.abort(reason);
    await Promise.all([next, interruptedRead].map(p => assert.rejects(p, { code: 'ABORT_ERR' })));
    const stream = fs.createReadStream('input');
    const closed = once(stream, 'close');
    stream.destroy();
    await closed;
    const writer = new AbortController();
    await assert.rejects(fsp.writeFile('output', interrupted(reason, writer),
      { signal: writer.signal }), { code: 'ABORT_ERR' });
    await assert.rejects(fsp.writeFile('output', interrupted(reason)), error => error === reason);
    const directory = await fsp.opendir('nested', { recursive: true });
    await directory.read();
    await directory.close();
    const { path, handle } = await fsp.mkstemp('tmp-');
    await Promise.all([handle.write('ok'), handle.stat(), handle.close(), handle.close()]);
    await fsp.unlink(path);
  }
  const file = await fsp.open('input');
  fs.closeSync(file.fd);
  await assert.rejects(file.close(), { code: 'EBADF' });
  console.log(file.fd, fs.readFileSync('output', 'utf8'));
  console.log('done');
}
run().catch(err => { console.error(err); process.exitCode = 1; });
