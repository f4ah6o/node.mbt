const report = value => console.log(JSON.stringify(value));
for (const r of [
  new Response(), new Response('', { status: 201, statusText: 'Created' }),
  Response.error(), Response.redirect('http://127.0.0.1/redirect', 307),
  Response.json({ ok: true, language: '日本語' }), new Response(new Blob(['abc'], { type: 'text/plain' })),
]) {
  let mutable = true;
  try { r.headers.set('x-check', 1); } catch { mutable = false; }
  report([r.status, r.statusText, r.ok, r.type, r.url, r.redirected, mutable, [...r.headers], r.body === null,
    r.bodyUsed, await r.text(), r.bodyUsed]);
}
const source = Uint8Array.of(0xaa, 0, 255, 1, 0xbb);
const bytes = new Response(source.subarray(1, 4));
source[1] = 37;
const clone = bytes.clone();
report([[...await bytes.bytes()], [...new Uint8Array(await clone.arrayBuffer())]]);
for (const type of ['text/PLAIN; Charset=UTF-8', 'text/plain;KEY="A; B"', 'unknown', 'text/plain;v=1;V=2']) {
  const response = new Response('ok', { headers: { 'Content-Type': type } });
  report((await response.blob()).type);
}
for (const f of [
  () => new Response('no', { status: 204 }), () => new Response(null, { status: 600 }),
  () => new Response('', { statusText: 'x\ny' }), () => Response.redirect('http://127.0.0.1/', 304),
  () => Response.json(undefined), () => clone.clone(), () => bytes.blob(),
]) {
  try { await f(); console.log('accepted'); } catch (error) { console.log(error.name); }
}
