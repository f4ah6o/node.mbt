'use strict';
const { EventSource: Client, MockAgent, getGlobalDispatcher, setGlobalDispatcher } = require('undici');
const Source = process.argv[2] === 'package' ? Client : globalThis.EventSource;
const origin = 'http://127.0.0.1';

(async () => {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const previous = getGlobalDispatcher();
  const pool = agent.get(origin);
  const route = { method: 'GET', path: '/feed' };
  pool.intercept({ ...route, headers: { accept: 'text/event-stream' } }).reply(200,
    ': sample\r\nretry: 2\nid: 45\nevent: note\ndata: 日本語\ndata: next\n\ndata: hello\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
  pool.intercept({ ...route, headers: { 'last-event-id': '45' } }).reply(204, '');
  setGlobalDispatcher(agent);
  const stream = new Source(origin + '/feed', { dispatcher: agent });
  const events = [];
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('EventSource did not terminate')), 4000);
      stream.onopen = () => events.push(['open', stream.readyState]);
      function onData(event) {
        events.push([event.type, event.data, event.lastEventId, event.origin]);
      }
      stream.addEventListener('note', onData);
      stream.onmessage = onData;
      stream.onerror = () => {
        events.push(['error', stream.readyState]);
        if (stream.readyState === stream.CLOSED) {
          clearTimeout(timer);
          resolve();
        }
      };
    });
    agent.assertNoPendingInterceptors();
    console.log(JSON.stringify(events));
  } finally {
    stream.close();
    setGlobalDispatcher(previous);
    await agent.close();
  }
})().catch(error => { console.error(error.name, error.message); process.exitCode = 1; });
