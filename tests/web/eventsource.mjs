import { Worker } from 'node:worker_threads';
import { once } from 'node:events';

function log(...values) { console.log(JSON.stringify(values)); }
const warnings = [];
process.on('warning', warning => warnings.push([warning.name, warning.code, warning.message]));
log(Object.keys(EventSource), Object.keys(EventSource.prototype), EventSource.length);
for (const operation of [
  () => new EventSource(),
  () => new EventSource('invalid'),
  () => new EventSource(Symbol()),
  () => new EventSource('data:,', 2),
  () => EventSource.prototype.close.call({}),
  () => Reflect.get(EventSource.prototype, 'url', {}),
]) {
  try { operation(); }
  catch (e) { log(e.name, e.code, e.message); }
}

const origin = 'http://127.0.0.1';
const chunks = Buffer.from(
  '\ufeff: comment\r\nretry: 2\nid: 1\nevent: update\rdata: first\rdata:  文🌐\n\n' +
  'data: next\n\nid: 2\n\ndata:\n\nid: invalid\u0000id\nevent: named\ndata\n\n' +
  'id: 3\ndata: last\n\nid: 4\ndata: incomplete\n'
);
async function events(route, terminalStatus) {
  const requests = [], records = [];
  const agent = {
    dispatch(options, handler) {
      const { headers, path, method } = options;
      requests.push([method, path, headers.Accept, headers['last-event-id'], headers['cache-control']]);
      const n = requests.length;
      const type = route === '/bad' ? 'text/plain' : 'text/event-stream; charset=UTF-8';
      const code = n === 1 ? 200 : terminalStatus;
      let closed = false;
      const controller = {
        rawHeaders: [Buffer.from('Content-Type'), Buffer.from(type)],
        pause() {}, resume() {}, abort() { closed = true; },
      };
      handler.onRequestStart(controller, null);
      setImmediate(() => {
        if (closed) return;
        handler.onResponseStart(controller, code, { 'content-type': type }, 'test');
        if (code === 200) {
          for (let i = 0; i < chunks.length && !closed; i += 4)
            handler.onResponseData(controller, chunks.subarray(i, i + 4));
        }
        if (!closed) handler.onResponseEnd(controller, {});
      });
      return true;
    },
  };
  const source = new EventSource(origin + route, { dispatcher: agent, withCredentials: 1 });
  log(source.url, source.readyState, source.withCredentials, source.onmessage,
    source instanceof EventTarget, Object.prototype.toString.call(source), requests.length);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { source.close(); reject(new Error('EventSource timeout')); }, 5000);
    const record = function(event) {
      records.push([this === source, event.target === this, event.type, event.constructor.name,
        this.readyState, event.data, event.lastEventId, event.origin]);
      if (route === '/close' && event.type === 'update') this.close();
      if (this.readyState === this.CLOSED) {
        clearTimeout(timer);
        resolve();
      }
    };
    source.onopen = () => { throw new Error('old handler'); };
    source.onopen = record;
    source.onmessage = record;
    source.onerror = record;
    for (const type of ['named', 'update']) source.addEventListener(type, record);
  });
  source.close();
  source.onmessage = null;
  log(requests, records, source.readyState, source.onmessage);
}
await events('/stream', 204);
await events('/bad', 204);
await events('/close', 204);
const text = new EventSource('data:text/event-stream,data%3A%20offline%0A%0A');
await new Promise((resolve, reject) => {
  text.onmessage = e => { log(e.data, e.origin, text.withCredentials); text.close(); resolve(); };
  text.onerror = () => reject(new Error('data URL should dispatch'));
});
log(warnings);

const worker = new Worker(`
  const http = require('node:http');
  require('node:worker_threads').parentPort.postMessage([typeof EventSource,
    typeof WebSocket, typeof CloseEvent, typeof MessageEvent, typeof http.WebSocket, typeof http.CloseEvent]);
`, { eval: true, execArgv: ['--no-experimental-eventsource', '--no-experimental-websocket'] });
const exit = once(worker, 'exit');
log(await once(worker, 'message'), await exit);
