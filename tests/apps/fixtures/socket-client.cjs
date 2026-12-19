'use strict';
const { io } = require('socket.io-client');
const address = 'http://127.0.0.1:' + Number(process.argv[2]);
const transport = process.argv[3];
const clients = [0, 1].map(() => io(address, {
  ...(transport === 'upgrade' ? {} : { transports: [transport] }),
  autoConnect: false, forceNew: true, reconnection: false, timeout: 4000
}));

function connect(socket) {
  const upgrade = transport !== 'upgrade' ? null : new Promise((resolve, reject) => {
    socket.io.once('open', () => {
      const engine = socket.io.engine;
      const initial = engine.transport.name;
      engine.once('upgrade', next => resolve([initial, next.name]));
      engine.once('upgradeError', reject);
    });
  });
  const connected = new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
    socket.connect();
  });
  return Promise.all([connected, upgrade]).then(([, result]) => result);
}

async function main() {
  const [publisher, subscriber] = clients;
  const upgrades = await Promise.all(clients.map(connect));
  const joined = await Promise.all(clients.map(s => s.timeout(4000).emitWithAck('join', 'sample')));
  const arrival = new Promise(resolve => {
    subscriber.once('delivery', (text, payload) => resolve([text, ...payload]));
  });
  const data = { text: '日本語', bytes: Buffer.from([255, 0, 1, 2]) };
  const sent = publisher.timeout(4000).emitWithAck('publish', data);
  const [ack, message] = await Promise.all([sent, arrival]);
  const mode = transport === 'upgrade' ? upgrades : publisher.io.engine.transport.name;
  console.log(JSON.stringify([mode, joined, ack, message]));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => {
  for (const client of clients) client.disconnect();
});
