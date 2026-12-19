'use strict';
const z = require('zlib');
const { finished } = require('stream/promises');
async function exercise() {
  for (const name of ['Gzip', 'ZstdCompress', 'DeflateRaw', 'BrotliCompress']) {
    const stream = z['create' + name]();
    stream.resume();
    const written = new Promise((resolve, reject) => stream.write('foo', err => err ? reject(err) : resolve()));
    try { stream.reset(); console.log('unexpected busy reset'); }
    catch (err) { console.log(name, err.message); }
    await written;
    await new Promise(resolve => stream.flush(resolve));
    const ended = finished(stream);
    stream.reset();
    stream.end('bar');
    try { await ended; console.log(name, 'finished'); }
    catch (err) { console.log(name, err.code); }
  }
  const stream = z.createDeflate();
  const parts = [];
  stream.on('data', data => parts.push(data));
  stream.write('alpha');
  await new Promise(resolve => stream.params(4, z.Z_FILTERED, resolve));
  stream.end('beta');
  await finished(stream);
  console.log(z.inflateSync(Buffer.concat(parts)).toString());
  const closing = z.createGunzip();
  closing.write(z.gzipSync('x'));
  await new Promise(resolve => closing.close(resolve));
  console.log(closing.destroyed, closing.closed);
}
exercise().then(() => console.log('done'), err => { throw err; });
