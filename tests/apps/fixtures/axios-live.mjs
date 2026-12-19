import axios from 'axios';
import Multipart from 'form-data';

const adapter = process.argv[3];
const client = axios.create({ baseURL: 'http://127.0.0.1:' + Number(process.argv[2]),
  proxy: false, timeout: 5000, adapter });
const form = adapter === 'http' ? new Multipart() : new FormData();
form.append('topic', 'first');
form.append('topic', '日本語');
const data = Uint8Array.of(255, 0, 1, 2);
if (adapter === 'http') {
  form.append('upload', Buffer.from(data), { filename: 'file.bin', contentType: 'application/octet-stream' });
} else {
  form.append('upload', new Blob([data], { type: 'application/octet-stream' }), 'file.bin');
}
const upload = await client.postForm('/form', form);
console.log(JSON.stringify([upload.status, upload.data]));

const parts = [1, 2, 3].map(n => new Uint8Array(65536).fill(n));
const stream = adapter === 'http' ? (await import('node:stream')).Readable.from(parts) :
  new ReadableStream({ start(controller) {
    for (const part of parts) controller.enqueue(part);
    controller.close();
  } });
const sent = await client.post('/stream', stream, { headers: { 'Content-Type': 'application/octet-stream' } });
console.log(JSON.stringify([sent.status, sent.data]));
const redirected = await client.get('/redirect', { responseType: 'text' });
console.log(JSON.stringify([redirected.status, redirected.data === '圧縮ストリーム'.repeat(256)]));
try { await client.get('/missing'); }
catch (error) { console.log(JSON.stringify([error.response?.status, error.code, axios.isAxiosError(error)])); }
