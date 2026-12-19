import { gzipSync } from 'node:zlib';

const origin = 'http://127.0.0.1';
const logs = [];
const dispatcher = {
  dispatch(options, handler) {
    const { origin, path, method, headers, body } = options;
    let closed = false;
    const controller = {
      rawHeaders: [], resume() {}, pause() {},
      abort(reason) {
        if (closed) return;
        closed = true;
        logs.push(['aborted', reason.name]);
        handler.onResponseError(this, reason);
      },
    };
    handler.onRequestStart(controller);
    if (path === '/abort') return true;
    if (path === '/error') throw Object.assign(new Error('disconnected'), { code: 'FIXTURE' });
    Promise.resolve().then(async () => {
      const parts = [];
      if (body) for await (const chunk of body) parts.push(chunk);
      const text = Buffer.concat(parts).toString();
      logs.push([method, origin, path, headers['X-Sample'], headers['content-length'], text]);
      if (path === '/redirect') {
        controller.rawHeaders = ['location', '/next?'];
        handler.onResponseStart(controller, 307, { location: '/next?' }, 'Temporary Redirect');
      } else {
        const response = gzipSync(JSON.stringify([method, text]));
        controller.rawHeaders = ['Content-Type', 'application/json', 'Content-Encoding', 'gzip',
          'Set-Cookie', 'a=1', 'Set-Cookie', 'b=2'].map(field => Buffer.from(field));
        handler.onResponseStart(controller, 201, {}, 'Created');
        handler.onResponseData(controller, response.subarray(0, 1));
        handler.onResponseData(controller, response.subarray(1));
      }
      closed = true;
      handler.onResponseEnd(controller, {});
    }).catch(cause => handler.onResponseError(controller, cause));
    return true;
  },
};

const request = new Request(origin + '/redirect', {
  method: 'POST', dispatcher, headers: { 'X-Sample': 'known' }, body: '投稿',
});
const redirected = await fetch(request.clone());
console.log(JSON.stringify([redirected.status, redirected.statusText, redirected.url, redirected.redirected,
  redirected.headers.getSetCookie(), await redirected.json()]));
const streamed = await fetch(origin + '/stream?item=42#client', {
  dispatcher, method: 'PUT', duplex: 'half',
  body: new ReadableStream({ start(controller) {
    for (const chunk of ['a', 'b', '三']) controller.enqueue(new TextEncoder().encode(chunk));
    controller.close();
  } }),
});
console.log(JSON.stringify([streamed.status, streamed.url, await streamed.json()]));
const aborter = new AbortController();
const pending = fetch(origin + '/abort', { dispatcher, signal: aborter.signal });
aborter.abort();
try { await pending; } catch (error) { console.log(error.name); }
try { await fetch(origin + '/error', { dispatcher }); }
catch (error) { console.log(error.name, error.message, error.cause?.code); }
for (const invalid of [null, false, 0, '']) {
  try { await fetch('data:,local', { dispatcher: invalid }); }
  catch (error) { console.log(error.name, error.code); }
}
console.log(JSON.stringify(logs));
