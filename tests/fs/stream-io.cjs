'use strict';
const fs = require('node:fs');
const { once } = require('node:events');

async function transfer(vector) {
  const file = vector ? 'writev' : 'write';
  const attempts = [];
  function write(fd, chunk, at, callback, original) {
    attempts.push(chunk.length);
    if (attempts.length === 1) {
      const busy = Object.assign(new Error('busy'), { code: 'EAGAIN' });
      process.nextTick(callback, busy, 0, original);
      return;
    }
    const n = fs.writeSync(fd, chunk, 0, Math.min(3, chunk.length), at);
    process.nextTick(callback, null, n, original);
  }
  const api = {
    open: fs.open,
    close: fs.close,
    write(fd, chunk, offset, length, at, callback) {
      write(fd, chunk.subarray(offset, offset + length), at, callback, chunk);
    }
  };
  if (vector) api.writev = (fd, chunks, at, callback) => {
    write(fd, Buffer.concat(chunks), at, callback, chunks);
  };
  const output = fs.createWriteStream(file, { fs: api });
  const done = once(output, 'close');
  output.cork();
  if (vector) {
    output.write('a');
    output.write('ab');
    output.write('cde');
    output.write('f');
  } else output.write('aabcdef');
  output.end();
  await done;
  console.log(file, attempts.join(','), output.bytesWritten, fs.readFileSync(file, 'utf8'));
}

async function close(pending) {
  const file = await fs.promises.open('write', 'r');
  const events = [];
  file.on('close', () => events.push('closing ' + (file.fd === -1)));
  const read = pending && file.readFile('utf8').then(text => events.push(text));
  const closing = file.close();
  events.push('requested ' + (file.fd === -1));
  await Promise.all([read, closing]);
  await file.close();
  console.log(JSON.stringify(events), file.fd);
}

transfer(false).then(() => transfer(true)).then(() => close(false)).then(() => close(true))
  .then(() => console.log('done'), error => { console.error(error); process.exitCode = 1; });
