const data = new FormData();
data.append('name', 'first\nsecond');
data.append('name', '日本語');
data.append('file', new Blob([Uint8Array.of(0, 1, 127, 255)], { type: 'application/octet-stream' }), 'x;y.bin');
const body = new Response(data);
const cloned = body.clone();
const mime = body.headers.get('content-type');
const boundary = mime.split('boundary=')[1];
const encoded = await body.text();
console.log(JSON.stringify([mime.split(';')[0], encoded.startsWith('--' + boundary + '\r\n'),
  encoded.endsWith('--' + boundary + '--\r\n')]));
const form = await cloned.formData();
const file = form.get('file');
console.log(JSON.stringify([form.getAll('name'), file.type, file.name, [...await file.bytes()]]));
