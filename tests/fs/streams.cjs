'use strict';
const fs = require('node:fs');
const { pipeline } = require('node:stream/promises');
const print = data => console.log(JSON.stringify(data));
const close = s => new Promise((resolve, reject) => {
  s.once('close', resolve);
  s.once('error', reject);
});
async function run() {
  fs.writeFileSync('src', '0123456789');
  const input = fs.createReadStream('src', { start: 1, end: 7, highWaterMark: 3 });
  const output = fs.createWriteStream('dst', { highWaterMark: 2, flush: true });
  const reads = [], writes = [];
  for (const name of ['open','ready','data','end','close']) {
    input.on(name, data => reads.push(name === 'data' ? data.toString() : name));
  }
  for (const name of ['open','ready','finish','close']) output.on(name, () => writes.push(name));
  const finished = Promise.all([close(input), close(output)]);
  await pipeline(input, output);
  await finished;
  print([reads, writes, input.bytesRead, output.bytesWritten, fs.readFileSync('dst', 'utf8')]);
  const fd = fs.openSync('dst', 'r');
  const view = fs.createReadStream(null, { fd, highWaterMark: 2, autoClose: false });
  let chunks = '';
  for await (const part of view) chunks += part;
  print([chunks, view.autoClose, view.bytesRead, fs.fstatSync(fd).size]);
  await new Promise(resolve => view.close(resolve));
  print([view.closed, view.fd, view.pending]);
  const handle = await fs.promises.open('lines','w+');
  const writer = handle.createWriteStream({ start: 0 });
  const writerClosed = close(writer);
  const finish = new Promise((resolve,reject) => writer.on('finish',resolve).on('error',reject));
  writer.cork();
  writer.write('one\r\n');
  writer.write('東京\n');
  writer.uncork();
  writer.end('last');
  await finish;
  await writerClosed;
  const reader = await fs.promises.open('lines', 'r');
  const lines = [];
  for await (const line of reader.readLines({ start:0, highWaterMark:2 })) lines.push(line);
  print([lines, writer.bytesWritten]);
  await reader.close();
  const errorEvents = [];
  await new Promise(resolve => fs.createReadStream('missing')
    .on('error', e => errorEvents.push(e.code))
    .on('close', resolve));
  print(errorEvents);
  console.log('done');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
