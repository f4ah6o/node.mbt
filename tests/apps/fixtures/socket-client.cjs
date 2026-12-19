'use strict';
const { io } = require('socket.io-client');
const address = 'http://127.0.0.1:' + Number(process.argv[2]);
const transport = process.argv[3];
const clients = [0, 1].map(() => io(address, {
  transports: [transport], autoConnect: false, forceNew: true, reconnection: false, timeout: 4000
}));

function connect(socket) {
  return new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
    socket.connect();
  });
}

async function main() {
  const [publisher, subscriber] = clients;
  await Promise.all(clients.map(connect));
  const joined = await Promise.all(clients.map(s => s.timeout(4000).emitWithAck('join', 'sample')));
  const arrival = new Promise(resolve => {
    subscriber.once('delivery', (text, payload) => resolve([text, ...payload]));
  });
  const data = { text: '日本語', bytes: Buffer.from([255, 0, 1, 2]) };
  const sent = publisher.timeout(4000).emitWithAck('publish', data);
  const [ack, message] = await Promise.all([sent, arrival]);
  console.log(JSON.stringify([publisher.io.engine.transport.name, joined, ack, message]));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => {
  for (const client of clients) client.disconnect();
});
