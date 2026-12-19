import fetch, { FormData, Request, Response, File, fileFrom, blobFromSync } from 'node-fetch';

const mode = process.argv[2];
if (mode === 'data') {
  const response = await fetch('data:application/json;charset=utf-8,' + encodeURIComponent('{"message":"日本語"}'));
  const cloned = response.clone();
  console.log(response.status, response.headers.get('content-type'), (await response.json()).message);
  console.log(await cloned.text(), response.bodyUsed, cloned.bodyUsed);
  try { await response.text(); } catch (error) { console.log(error.name); }
  try { await fetch('fixture:unsupported'); } catch (error) { console.log(error.name, error.message); }
} else if (mode === 'multipart') {
  const file = new File([new Uint8Array([0, 1, 254, 255]), '添付'], 'sample.bin',
    { type: 'application/octet-stream' });
  const data = new FormData();
  data.append('name', 'first');
  data.append('name', '次');
  data.append('file', file);
  const request = new Request('http://127.0.0.1/upload', { method: 'POST', body: data });
  const bytes = Buffer.from(await request.arrayBuffer());
  const boundary = request.headers.get('content-type').split('boundary=')[1];
  console.log(bytes.includes('--' + boundary), bytes.includes('--' + boundary + '--'));
  const decoded = await new Response(bytes, { headers: request.headers }).formData();
  const value = decoded.get('file');
  console.log(JSON.stringify(decoded.getAll('name')), value.name, value.type,
    Buffer.from(await value.arrayBuffer()).toString('hex'));
} else if (mode === 'files') {
  const file = await fileFrom('desktop/locales/ja.json', 'application/json');
  const blob = blobFromSync('desktop/assets/count.txt', 'text/plain');
  console.log(file.name, file.size, file.type, (await new Response(file).json()).title);
  console.log(blob.size, blob.type, (await blob.text()).trim());
  console.log(await file.slice(10, 16).text());
  try { await fileFrom('absent.txt'); } catch (error) { console.log(error.code); }
} else {
  throw new Error('unknown mode');
}
