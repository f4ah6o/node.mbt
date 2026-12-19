const url = 'http://127.0.0.1/item?q=42#location';
const simple = new Request(url);
console.log(JSON.stringify([simple.url, simple.method, simple.body, simple.bodyUsed, simple.mode,
  simple.cache, simple.credentials, simple.referrer, simple.referrerPolicy, simple.redirect,
  simple.destination, simple.integrity, simple.duplex, simple.keepalive, simple.isHistoryNavigation]));
const ctrl = new AbortController();
const req = new Request(url, { method: 'post', headers: { 'x-message': 'yes' }, body: 'hello', signal: ctrl.signal });
const clone = req.clone();
clone.headers.set('x-message', 'changed');
console.log(JSON.stringify([req.method, req.headers.get('x-message'), req.headers.get('Content-Type'),
  clone.headers.get('x-message'), req.bodyUsed, clone.bodyUsed, clone.signal === req.signal]));
console.log(await clone.text());
console.log(JSON.stringify([req.bodyUsed, clone.bodyUsed, req.body.locked]));
const moved = new Request(req);
console.log(JSON.stringify([req.bodyUsed, req.body.locked, moved.bodyUsed, moved.body.locked]));
console.log(await moved.text());
ctrl.abort('cancelled');
console.log(JSON.stringify([req.signal.aborted, clone.signal.reason, moved.signal.reason]));
for (const options of [{}, { method: 'POST' }, { body: 'override' }]) {
  const original = new Request(url, {
    method: 'POST', body: 'input', referrer: 'http://127.0.0.1/origin', referrerPolicy: 'origin',
  });
  const stream = original.body;
  const copy = new Request(original, options);
  console.log(JSON.stringify([original.body === stream, original.bodyUsed, stream.locked,
    copy.referrer, copy.referrerPolicy, await copy.text()]));
}
for (const f of [
  () => new Request('/relative'),
  () => new Request('http://dummy:dummy@127.0.0.1/'),
  () => new Request(url, { method: 'TRACE' }),
  () => new Request(url, { method: 'GET', body: 'no' }),
  () => new Request(url, { cache: 'only-if-cached' }),
  () => new Request(url, { mode: 'navigate' }),
  () => new Request(url, { window: {} }),
  () => new Request(url, { method: 'POST', body: new ReadableStream() }),
  () => moved.clone(), () => moved.text(),
]) {
  try { await f(); console.log('accepted'); } catch (error) { console.log(error.name); }
}
