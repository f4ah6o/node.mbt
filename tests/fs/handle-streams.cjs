'use strict';
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const readline = require('node:readline');

async function main() {
  const path = 'handle-streams';
  const text = 'line 1\nline 2\r\nlast';
  const { createReadStream, createWriteStream, ReadStream, WriteStream } = fs;
  const unexpected = () => { throw new Error('dispatched through a public fs property'); };
  try {
    fs.createReadStream = fs.createWriteStream = unexpected;
    fs.ReadStream = fs.WriteStream = unexpected;
    const writer = await fs.promises.open(path, 'w');
    const output = writer.createWriteStream();
    assert.ok(output instanceof WriteStream);
    const close = once(output, 'close');
    output.end(text);
    await close;
    assert.equal(writer.fd, -1);

    const reader = await fs.promises.open(path);
    const original = reader.createReadStream;
    let calls = 0;
    reader.createReadStream = function(options) {
      calls++;
      const stream = original.call(this, options);
      assert.ok(stream instanceof ReadStream);
      return stream;
    };
    const lines = reader.readLines({ highWaterMark: 2 });
    assert.equal(lines instanceof readline.Interface, false);
    assert.equal(lines instanceof readline.promises.Interface, false);
    assert.equal(typeof lines.question, 'undefined');
    const values = [];
    for await (const value of lines) values.push(value);
    assert.deepEqual(values, ['line 1', 'line 2', 'last']);
    assert.equal(calls, 1);
    await reader.close();
  } finally {
    Object.assign(fs, { createReadStream, createWriteStream, ReadStream, WriteStream });
  }

  for (const autoClose of [false, true]) {
    for (const byob of [false, true]) {
      const file = await fs.promises.open(path);
      const read = file.read;
      const sizes = [];
      file.read = function(view, offset, length) {
        assert.equal(this, file);
        assert.equal(arguments.length, 3);
        assert.equal(offset, 0);
        assert.equal(length, view.byteLength);
        sizes.push(length);
        return read.call(this, view, offset, length);
      };
      const stream = file.readableWebStream({ autoClose });
      file.read = unexpected;
      const reader = stream.getReader(byob ? { mode: 'byob' } : undefined);
      const chunks = [];
      for (;;) {
        const { value, done } = byob ? await reader.read(new Uint8Array(6)) : await reader.read();
        if (done) break;
        chunks.push(value);
      }
      assert.equal(Buffer.concat(chunks).toString(), text);
      assert.ok(sizes.length > 1);
      assert.ok(sizes.every(size => size === (byob ? 6 : 16384)));
      assert.equal(file.listenerCount('close'), autoClose ? 0 : 1);
      await file.close();
      assert.equal(file.listenerCount('close'), 0);
    }
  }
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
