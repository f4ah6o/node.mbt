'use strict';

const { Agent, EventSource, H2CClient, request } = require('undici');
const { profile } = require('./profile.json');
const assert = require('node:assert/strict');
const h2 = profile === 'undici-events-h2c';

async function run(port, pair) {
  const origin = 'http://127.0.0.1:' + port;
  const connect = pair ? (_, ready) => {
    const socket = pair();
    if (h2) socket.alpnProtocol = 'h2';
    setImmediate(() => ready(null, socket));
    return socket;
  } : {};
  const dispatcher = h2 ? new H2CClient(origin, { connect }) :
    new Agent({ connect, connections: 1, allowH2: false });
  const events = [];
  const watch = setTimeout(() => { throw new Error('event stream stalled'); }, 5000);
  const source = new EventSource(origin + '/subscribe', { dispatcher });
  try {
    await new Promise(resolve => {
      source.onopen = () => events.push(['open', source.readyState]);
      function receive(event) {
        assert.equal(event.origin, origin);
        events.push([event.type, event.data, event.lastEventId]);
      }
      source.addEventListener('note', receive);
      source.addEventListener('update', receive);
      source.onmessage = receive;
      source.onerror = () => {
        events.push(['error', source.readyState]);
        if (source.readyState === source.CLOSED) resolve();
      };
    });
    assert.deepEqual(events.filter(row => row.length === 3), [
      ['note', '日本語\nsecond', '42'], ['message', 'hello', '42'], ['update', '更新', '43'],
    ]);
    const stop = await request(origin + '/stop', { dispatcher });
    assert.equal(await stop.body.text(), 'done');
    console.log(JSON.stringify(events));
  } finally {
    source.close();
    await dispatcher.close();
    clearTimeout(watch);
  }
}

module.exports = run;
if (require.main === module) run(Number(process.argv[2])).then(() => console.log('CLIENT_DONE'), err => {
  console.error(err.stack || err);
  process.exitCode = 1;
});
