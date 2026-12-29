// Flags: --experimental-vfs
'use strict';
const assert = require('node:assert/strict');
const { once } = require('node:events');
const volume = require('node:vfs').create({ emitExperimentalWarning: false });

async function main() {
  volume.mkdirSync('/dir');
  volume.writeFileSync('/dir/one', '12345678');
  const dir = volume.opendirSync('/dir');
  volume.writeFileSync('/dir/two', 'second');
  const item = await dir.read();
  assert.equal(item.name, 'one');
  assert.equal(dir.readSync(), null);
  dir[Symbol.dispose]();
  await assert.rejects(dir.read(), { code: 'ERR_DIR_CLOSED' });
  const fd = volume.openSync('/dir/one', 'r+');
  const out = volume.createWriteStream('unused', { fd, start: 2, autoClose: false });
  const ready = once(out, 'ready');
  const finish = once(out, 'finish');
  assert.equal(out.pending, true);
  await ready;
  out.write('ab');
  out.end('cd');
  await finish;
  assert.equal(out.bytesWritten, 4);
  assert.equal(volume.readFileSync('/dir/one', 'utf8'), '12abcd78');
  const input = volume.createReadStream('unused', { fd, start: 1, end: 6, highWaterMark: 2 });
  const events = [];
  input.on('open', number => events.push('open ' + (number === fd)));
  input.on('ready', () => events.push('ready'));
  input.on('data', bytes => events.push(bytes.toString()));
  await once(input, 'close');
  assert.equal(input.bytesRead, 6);
  assert.throws(() => volume.closeSync(fd), { code: 'EBADF' });
  assert.throws(() => volume.createReadStream('/dir/one', { start: 2, end: 0 }),
                { code: 'ERR_OUT_OF_RANGE' });
  const blob = volume.openAsBlob('/dir/one', { type: 'text/plain' });
  volume.unlinkSync('/dir/one');
  console.log(events.join('|'), blob.type, await blob.text());
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
