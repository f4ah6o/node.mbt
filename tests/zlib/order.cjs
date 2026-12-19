'use strict';
const z = require('node:zlib');
async function trace(kind) {
  const stream = kind === 'invalid' ? z.createGunzip() : z.createGzip();
  const events = [];
  for (const event of ['prefinish', 'finish', 'error', 'end', 'close']) {
    stream.on(event, err => events.push(err ? event + ':' + err.code : event));
  }
  stream.on('data', chunk => events.push('chunk:' + chunk.length));
  const closed = new Promise(resolve => stream.once('close', resolve));
  if (kind === 'queued' || kind === 'write' || kind === 'invalid') {
    stream.write('first', () => events.push('write-1'));
    if (kind === 'invalid') stream.write('second', () => events.push('write-2'));
  }
  const final = kind === 'queued' || kind === 'end' ? 'last' : undefined;
  stream.end(final, () => events.push('end-callback'));
  await closed;
  console.log(kind, events.join(' '));
}
async function main() {
  for (const kind of ['empty', 'write', 'end', 'queued', 'invalid']) await trace(kind);
  const stream = z.createZstdCompress();
  const parts = [];
  const closed = new Promise(resolve => stream.once('close', resolve));
  stream.on('data', value => parts.push(value));
  stream.write('first');
  stream.flush(z.constants.ZSTD_e_end);
  stream.end('next');
  await closed;
  const wire = Buffer.concat(parts);
  console.log(z.zstdDecompressSync(wire).toString(), wire.toString('hex'));
}
main().then(() => console.log('done'), err => { throw err; });
