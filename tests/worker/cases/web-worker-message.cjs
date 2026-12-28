'use strict';
const assert = require('node:assert/strict');
const input = `
  const order = [];
  addEventListener('message', () => order.push('listener'));
  onmessage = function(event) {
    order.push('handler');
    const { port, data } = event.data;
    port.postMessage('outbound');
    const state = [order, this === self, port === event.ports[0], Object.isFrozen(event.ports)];
    postMessage({ state, port, data }, { transfer: new Set([data, port]) });
    postMessage(data.byteLength);
    close();
  };
`;

async function run(type) {
  const worker = new Worker('data:text/javascript,' + encodeURIComponent(input), { type });
  const { port1, port2 } = new MessageChannel();
  const data = new ArrayBuffer(4);
  new Uint8Array(data).set([5, 8, 13, 21]);
  const trace = [];
  const transfer = {
    get [Symbol.iterator]() {
      trace.push('get');
      return function* () {
        trace.push(this === transfer);
        yield port1;
        yield data;
      };
    },
  };
  const replies = [];
  let returned;
  try {
    const result = new Promise((resolve, reject) => {
      worker.onerror = e => reject(e.error || new Error(e.message));
      worker.onmessage = event => {
        if (typeof event.data === 'number') return resolve(event.data);
        replies.push(event.data.state, Array.from(new Uint8Array(event.data.data)),
          event.target === worker, event.currentTarget === worker, event.ports[0] === event.data.port);
        returned = event.ports[0];
        returned.postMessage('inbound');
      };
    });
    const messages = new Promise(resolve => {
      const seen = [];
      port2.onmessage = e => {
        seen.push(e.data);
        if (seen.length === 2) resolve(seen);
      };
    });
    assert.equal(worker.postMessage({ port: port1, data }, transfer), undefined);
    assert.deepEqual(trace, ['get', true]);
    assert.equal(data.byteLength, 0);
    assert.equal(await result, 0);
    assert.deepEqual(replies, [[['listener', 'handler'], true, true, true], [5, 8, 13, 21], true, true, true]);
    assert.deepEqual(await messages, ['outbound', 'inbound']);
    console.log(type, JSON.stringify(replies));
  } finally {
    returned?.close();
    port1.close();
    port2.close();
    worker.terminate();
  }
}
run('classic').then(() => run('module'))
  .catch(error => { console.error(error); process.exitCode = 1; });
