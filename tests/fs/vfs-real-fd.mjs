// Flags: --experimental-vfs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { create, RealFSProvider } from 'node:vfs';

fs.mkdirSync('backing');
const provider = new RealFSProvider('backing');
const volume = create(provider, { emitExperimentalWarning: false });
const root = volume.mount();
try {
  // A file descriptor follows the original inode across a rename and a
  // replacement at the original name. Whole reads leave its cursor alone.
  const path = root + '/bytes';
  const fd = fs.openSync(path, 'w+');
  try {
    fs.writeFileSync(fd, new Uint8Array([255, 97, 98, 99, 255]).subarray(1, 4));
    fs.renameSync('backing/bytes', 'backing/retained');
    fs.writeFileSync('backing/bytes', 'new');
    assert.equal(fs.readFileSync(fd, 'utf8'), 'abc');
    fs.writeFileSync(fd, 'def');
    assert.equal(fs.readFileSync('backing/retained', 'utf8'), 'abcdef');
    assert.equal(fs.readFileSync(path, 'utf8'), 'new');
    assert.equal(fs.fstatSync(fd).size, 6);
  } finally {
    fs.closeSync(fd);
  }

  const original = '資料'.repeat(18000) + '!';
  await volume.promises.writeFile(root + '/large', original);
  const handle = await provider.open('/large', 'r+');
  try {
    fs.renameSync('backing/large', 'backing/moved');
    const buf = Buffer.alloc(3);
    assert.equal((await handle.read(buf, 0, buf.length, null)).bytesRead, 3);
    assert.equal(buf.toString(), '資');
    assert.equal(handle.readFileSync('utf8'), original);
    assert.equal(await handle.readFile('utf8'), original);
    await handle.writeFile(['ABC', new Uint8Array([0, 1]), Buffer.from('!')], { flush: true });
    await handle.truncate(9);
    assert.deepEqual(await handle.readFile(), Buffer.concat([buf, Buffer.from('ABC\x00\x01!')]));
  } finally {
    await handle.close();
  }
  await handle.close();
  assert.equal(handle.closed, true);
  await assert.rejects(handle.readFile(), { code: 'EBADF' });

  const output = await provider.open('/partial', 'w');
  let started = false;
  try {
    const ac = new AbortController();
    await assert.rejects(
      output.writeFile((async function* () {
        started = true;
        yield 'unused';
      })(), { signal: AbortSignal.abort() }),
      { name: 'AbortError', code: 'ABORT_ERR' }
    );
    assert.equal(started, false);
    await assert.rejects(
      output.writeFile((async function* () {
        yield 'committed';
        ac.abort();
        yield 'cancelled';
      })(), { signal: ac.signal }),
      { name: 'AbortError' }
    );
  } finally {
    await output.close();
  }
  assert.equal(fs.readFileSync('backing/partial', 'utf8'), 'committed');
} finally {
  volume.unmount();
}
console.log('done');
