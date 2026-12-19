'use strict';
const z = require('node:zlib');
function flushed(stream, chunks, mode) {
  return new Promise((resolve, reject) => {
    const data = [];
    const onData = chunk => data.push(chunk);
    stream.on('error', reject);
    stream.on('data', onData);
    for (const chunk of chunks) stream.write(chunk);
    const finish = () => {
      stream.removeListener('error', reject);
      stream.removeListener('data', onData);
      resolve(Buffer.concat(data));
    };
    if (mode === undefined) stream.flush(finish);
    else stream.flush(mode, finish);
  });
}
async function send() {
  const encoder = z.createDeflateRaw({ chunkSize: 64 });
  const decoder = z.createInflateRaw({ chunkSize: 64 });
  const trailer = Buffer.from([0, 0, 255, 255]);
  for (const reset of [false, true, true]) {
    const bytes = Buffer.from('alpha βeta '.repeat(120));
    const frame = await flushed(encoder, [bytes.subarray(0, 42), bytes.subarray(42)], z.Z_SYNC_FLUSH);
    const wire = frame.subarray(0, frame.length - 4);
    const plain = await flushed(decoder, [wire, trailer]);
    console.log(JSON.stringify([reset, frame.subarray(-4).equals(trailer),
      plain.equals(bytes), encoder.bytesWritten, plain.length]));
    if (reset) { encoder.reset(); decoder.reset(); }
  }
  encoder.close();
  decoder.close();
}
send().then(() => console.log('done'), e => { throw e; });
