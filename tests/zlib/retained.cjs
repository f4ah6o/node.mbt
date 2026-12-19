'use strict';
const z = require('node:zlib');
const chunks = [Buffer.from('abc'), Buffer.from('東京'), Buffer.from('123'.repeat(1200))];

function compress(name) {
  const codec = new z[name]({ chunkSize: 64 });
  const handle = codec._handle;
  const close = handle.close;
  const output = [];
  let closes = 0;
  handle.close = () => { closes++; };
  try {
    for (const chunk of chunks) {
      output.push(Buffer.from(codec._processChunk(chunk, z.constants.Z_NO_FLUSH)));
      codec._handle = handle;
    }
    output.push(codec._processChunk(Buffer.alloc(0), z.constants.Z_FINISH));
    console.log(name, typeof close, closes, codec._handle === null);
    return Buffer.concat(output);
  } finally {
    codec._handle = handle;
    handle.close = close;
    codec.close();
  }
}

for (const [name, decode] of [['Gzip', 'gunzipSync'], ['DeflateRaw', 'inflateRawSync']]) {
  const wire = compress(name);
  console.log(z[decode](wire).equals(Buffer.concat(chunks)));
}
console.log('done');
