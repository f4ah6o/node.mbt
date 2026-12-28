'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { once } = require('node:events');
const { spawnSync } = require('node:child_process');

async function run() {
  if (process.argv[2] === 'pipe') {
    const input = new fs.createReadStream(null, { fd: 0, end: 1, autoClose: false });
    let data = '';
    input.on('data', chunk => { data += chunk; });
    await once(input, 'end');
    process.stdout.write(data);
    return;
  }
  for (const construct of [false, true]) {
    const open = (factory, options) => construct ?
      new factory('item', options) : factory('item', options);
    const output = open(fs.createWriteStream, { highWaterMark: 1 });
    assert.ok(output instanceof fs.WriteStream);
    const written = once(output, 'close');
    output.end('abcde');
    await written;
    const input = open(fs.createReadStream, { end: 1, encoding: 'utf8' });
    assert.ok(input instanceof fs.ReadStream);
    let data = '';
    input.on('data', chunk => { data += chunk; });
    await once(input, 'close');
    console.log(construct, data, input.bytesRead, output.bytesWritten,
      input instanceof fs.createReadStream, output instanceof fs.createWriteStream);
  }
  // An end without a start is a byte limit, including on a non-seekable fd.
  const pipe = spawnSync(process.execPath, [__filename, 'pipe'],
    { encoding: 'utf8', input: 'sample' });
  assert.equal(pipe.status, 0, pipe.stderr);
  assert.equal(pipe.stdout, 'sa');
  console.log('done');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
