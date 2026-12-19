import { createServer } from 'node:http';
import { once } from 'node:events';
import { gzipSync, brotliCompressSync, deflateRawSync, deflateSync, zstdCompressSync } from 'node:zlib';

const body = Buffer.from('圧縮の試験'.repeat(8192));
const packets = [
  ['deflate', deflateRawSync(body)],
  ['deflate', deflateSync(body)],
  ['x-gzip', gzipSync(body)],
  ['gzip, br', brotliCompressSync(gzipSync(body))],
  ['zstd', zstdCompressSync(body)],
  ['custom, gzip', body],
  ['identity', body],
  ['gzip, gzip, gzip, gzip, gzip, gzip', body],
];
const server = createServer((req, res) => {
  const [encoding, bytes] = packets[Number(req.url.slice(1))];
  res.writeHead(200, { 'Content-Encoding': encoding });
  res.write(bytes.subarray(0, 1));
  res.end(bytes.subarray(1));
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
try {
  for (const [index, [encoding, bytes]] of packets.entries()) {
    const url = origin + '/' + index;
    try {
      const response = await fetch(url);
      const data = await response.bytes();
      // Node schedules the Resource Timing entry after the body stream
      // finishes. Let those callbacks run before checking the byte counts.
      await new Promise(resolve => setImmediate(resolve));
      const [entry] = performance.getEntriesByName(url, 'resource');
      console.log(index, response.headers.get('content-encoding') === encoding, body.equals(data),
        entry?.encodedBodySize, bytes.length, entry?.decodedBodySize, data.length);
    } catch (error) {
      console.log(index, error.name);
    }
  }
} finally {
  await new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
}
