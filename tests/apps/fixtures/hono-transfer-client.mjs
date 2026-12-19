const live = process.argv[2] !== undefined;
const origin = live ? 'http://127.0.0.1:' + Number(process.argv[2]) : 'http://127.0.0.1';
const request = live ? fetch : (await import('./hono-transfer.mjs')).default.request;

const form = new FormData();
form.append('topic', 'first');
form.append('topic', '日本語');
form.append('upload', new Blob([Uint8Array.of(255, 0, 1, 2)], { type: 'application/octet-stream' }), 'file.bin');
const sent = await request(origin + '/form', { method: 'POST', body: form });
console.log(JSON.stringify([sent.status, await sent.json()]));

const upload = new ReadableStream({
  start(controller) {
    for (const value of [1, 2, 3]) controller.enqueue(new Uint8Array(65536).fill(value));
    controller.close();
  },
});
const split = await request(origin + '/stream', { method: 'POST', body: upload, duplex: 'half' });
console.log(JSON.stringify([split.status, await split.json()]));

const packed = await request(origin + '/packed');
const text = live ? await packed.text() : (await import('node:zlib')).gunzipSync(await packed.bytes()).toString();
console.log(JSON.stringify([packed.status, packed.headers.get('content-encoding'), text === '圧縮ストリーム'.repeat(256)]));
