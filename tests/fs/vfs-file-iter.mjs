// Flags: --experimental-stream-iter --experimental-vfs
import assert from 'node:assert/strict';
import { open, readFile } from 'node:fs/promises';
import { create } from 'node:vfs';

const volume = create({ emitExperimentalWarning: false });
volume.writeFileSync('/data', 'original');
const root = volume.mount();
const path = root + '/data';

function badDescriptor(syscall) {
  return error => {
    assert.equal(error.name, 'Error');
    assert.equal(error.code, 'EBADF');
    assert.equal(error.errno, -9);
    assert.equal(error.syscall, syscall);
    assert.deepEqual(Object.keys(error), ['errno', 'code', 'syscall']);
    return true;
  };
}

try {
  for (const autoClose of [false, true]) {
    for (const sync of [false, true]) {
      const file = await open(path, 'r+');
      const events = [];
      file.on('close', () => events.push(file.fd < 0 ? 'closed' : 'open'));
      const options = { autoClose, chunkSize: 2 };
      const source = sync ? file.pullSync(options) : file.pull(options);
      // Construction is lazy. An ordinary handle read still uses the provider.
      assert.equal(await file.readFile('utf8'), 'original');
      if (sync) {
        assert.throws(() => source[Symbol.iterator]().next(), badDescriptor('read'));
      } else {
        const result = source[Symbol.asyncIterator]().next();
        assert.throws(() => file.writer(), { code: 'ERR_INVALID_STATE' });
        await assert.rejects(result, badDescriptor('read'));
      }
      assert.deepEqual(events, autoClose ? ['closed'] : []);
      if (!autoClose) assert.equal(file.writer().endSync(), 0);
      await file.close();
      console.log('read', sync, autoClose, events.join(','));
    }

    const file = await open(path, 'r+');
    const events = [];
    file.on('close', () => events.push('closed'));
    const writer = file.writer({ autoClose });
    assert.equal(writer.writeSync('a'), false);
    assert.equal(writer.writevSync(['b', 'c']), false);
    assert.equal(writer.writeSync(''), true);
    await writer.writev([]);
    await assert.rejects(writer.write('a'), badDescriptor('write'));
    await assert.rejects(writer.writev(['b', 'c']), badDescriptor('write'));
    assert.throws(() => file.pullSync(), { code: 'ERR_INVALID_STATE' });
    assert.deepEqual(events, []);
    writer.fail();
    assert.deepEqual(events, autoClose ? ['closed'] : []);
    assert.equal(file.fd < 0, autoClose);
    if (!autoClose) assert.equal(await file.writer().end(), 0);
    await file.close();
    console.log('write', autoClose, events.join(','));
    assert.equal(await readFile(path, 'utf8'), 'original');
  }
} finally {
  volume.unmount();
}
console.log('done');
