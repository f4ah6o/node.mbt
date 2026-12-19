// A hand-written multipart body exercises parsing independently of serialization.
const payload = Buffer.concat([
  Buffer.from('--case\r\nContent-Disposition: form-data; name="item"\r\n\r\n日本語\r\n'),
  Buffer.from('--case\r\nContent-Disposition: form-data; name="upload"; filename="a;b.txt"\r\n'),
  Buffer.from('Content-Type: text/plain\r\n\r\n'),
  Buffer.from([0, 255, 37]),
  Buffer.from('\r\n--case--\r\n'),
]);
const form = await new Response(payload, {
  headers: { 'Content-Type': 'multipart/form-data; boundary="case"' },
}).formData();
const file = form.get('upload');
console.log(JSON.stringify([form.get('item'), file.name, file.type, [...await file.bytes()]]));
for (const disposition of [
  'name=" field;%22%20%0d%0A "',
  'name="text"; filename="a\\b%22.txt"',
  "name=upload; filename=ascii; filename*=utf-8'ja'%E6%97%A5%E6%9C%AC.txt",
]) {
  const data = '--b\r\nContent-Disposition: form-data; ' + disposition + '\r\n\r\nvalue\r\n--b--';
  const fields = await new Response(data, {
    headers: { 'Content-Type': 'multipart/form-data; boundary=b' },
  }).formData();
  for (const [key, item] of fields) console.log(JSON.stringify([key, item.name ?? item]));
}
