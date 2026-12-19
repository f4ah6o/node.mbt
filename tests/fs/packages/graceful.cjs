'use strict';
const path = require('node:path');
const fs = require(path.join(process.argv[2], 'graceful-fs'));
const { pipeline } = require('node:stream/promises');
const { once } = require('node:events');

async function run() {
  fs.writeFileSync('input', 'hello, 東京\n'.repeat(32));
  const read = fs.createReadStream('input', { highWaterMark: 17 });
  const write = fs.createWriteStream('output', { highWaterMark: 7 });
  const inputEvents = [], outputEvents = [];
  for (const event of ['open', 'ready', 'end', 'close']) read.on(event, () => inputEvents.push(event));
  for (const event of ['open', 'ready', 'finish', 'close']) write.on(event, () => outputEvents.push(event));
  const closed = Promise.all([once(read, 'close'), once(write, 'close')]);
  await pipeline(read, write);
  await closed;
  console.log(inputEvents.join(','), outputEvents.join(','));
  const contents = await new Promise((resolve, reject) => {
    fs.readFile('output', (err, value) => err ? reject(err) : resolve(value));
  });
  console.log(read.bytesRead, write.bytesWritten, contents.equals(fs.readFileSync('input')));
  const missing = fs.createReadStream('missing');
  const errors = [];
  missing.on('error', error => errors.push(error.code));
  await new Promise(resolve => missing.on('close', resolve));
  console.log(errors.join(','));
  console.log('done');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
