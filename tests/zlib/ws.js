// Exercise ws's original RFC 7692 implementation, including fragmentation,
// context reuse, and negotiated stream resets. The package path is supplied by
// interop.py so no package fetch or bundling occurs during a test.
'use strict';
const Deflate = require(process.argv[2] + '/lib/permessage-deflate.js');
const invoke = (handle, method, data, fin) => new Promise((resolve, reject) =>
  handle[method](data, fin, (err, output) => err ? reject(err) : resolve(output)));
async function exchange(reset) {
  const client = new Deflate({ clientNoContextTakeover: reset, maxPayload: 131072 });
  const server = new Deflate({ isServer: true, maxPayload: 131072 });
  const response = server.accept([reset ? { client_no_context_takeover: [true] } : {}]);
  client.accept([reset ? { client_no_context_takeover: [true] } : {}]);
  const result = [];
  try {
    for (const fin of [false, true, true, true]) {
      const data = Buffer.from('abc π😊 '.repeat(1024));
      const encoded = await invoke(client, 'compress', data, fin);
      const plain = await invoke(server, 'decompress', encoded, fin);
      if (!plain.equals(data)) throw new Error('payload mismatch');
      result.push([fin, encoded.length, plain.length]);
    }
    console.log(JSON.stringify([response, result]));
  } finally {
    client.cleanup();
    server.cleanup();
  }
}
exchange(false).then(() => exchange(true)).then(() => console.log('done'), e => { throw e; });
