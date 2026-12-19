'use strict';
const z = require('zlib');
const input = Buffer.alloc(131072, 0x42);
for (let i = 0; i < 12; i++) {
  z.gzip(input, () => { throw new Error('late callback'); });
  z.brotliCompress(input, () => { throw new Error('late callback'); });
}
console.log('done');
process.exit(17);
