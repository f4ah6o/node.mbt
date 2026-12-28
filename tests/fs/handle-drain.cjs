'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { once } = require('node:events');

async function writeThenClose(mode, autoClose, flush) {
  const file = await fs.promises.open('output', 'w');
  const descriptor = file.fd;
  const sequence = [];
  file.once('close', () => {
    assert.equal(file.fd, descriptor);
    sequence.push('file');
  });
  const stream = file.createWriteStream({ autoClose, flush, highWaterMark: 1 });
  const closed = once(stream, 'close');
  stream.once('finish', () => sequence.push('finish'));
  stream.once('close', () => sequence.push('close'));
  const callback = marker => error => {
    assert.ifError(error);
    sequence.push(marker);
  };
  if (mode === 'active') await new Promise(resolve => setImmediate(resolve));
  if (mode === 'corked') stream.cork();
  assert.equal(stream.write('one', callback('a')), false);
  stream.write('two', callback('b'));
  if (mode === 'end') stream.end('three', callback('end'));
  const closing = file.close();
  assert.equal(file.close(), closing);
  assert.equal(stream.writableEnded, true);
  assert.equal(stream.destroyed, false);
  assert.equal(file.fd, descriptor);
  await Promise.all([closing.then(() => sequence.push('settled')), closed]);
  const suffix = mode === 'end' ? ['end'] : [];
  assert.deepEqual(sequence, ['file', 'a', 'b', ...suffix, 'finish', 'close', 'settled']);
  const expected = mode === 'end' ? 'onetwothree' : 'onetwo';
  assert.equal(fs.readFileSync('output', 'utf8'), expected);
  assert.equal(stream.bytesWritten, expected.length);
  assert.equal(stream.fd, null);
  assert.equal(file.fd, -1);
  assert.notEqual(file.close(), file.close());
}

async function main() {
  for (const autoClose of [false, true]) {
    for (const flush of [false, true]) {
      for (const mode of ['pending', 'active', 'corked', 'end']) {
        await writeThenClose(mode, autoClose, flush);
      }
    }
  }
  const source = await fs.promises.open('output');
  const pending = source.readFile('utf8');
  const closing = source.close();
  assert.equal(source.close(), closing);
  const info = source.stat();
  const [content, stats] = await Promise.all([pending, info, closing]);
  assert.equal(content, 'onetwothree');
  assert.equal(stats.size, content.length);
  await assert.rejects(source.stat(), { code: 'EBADF' });

  const input = await fs.promises.open('output');
  const stream = input.createReadStream({ autoClose: false });
  const closed = once(stream, 'close');
  const release = input.close();
  assert.equal(stream.destroyed, true);
  await Promise.all([closed, release]);
  assert.equal(input.fd, -1);
  assert.equal(stream.fd, null);
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
