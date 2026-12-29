'use strict';

const http = require('node:http');
const { Duplex } = require('node:stream');

// A fake connection per origin makes the order and the active/idle counts
// deterministic, including a replacement created before the old socket closes.
async function probe(maxTotalSockets, maxSockets, calls) {
  const agent = new http.Agent({ keepAlive: true, maxTotalSockets, maxSockets });
  const trace = [];
  let count = 0;
  const size = table => Object.values(table).reduce((sum, row) => sum + row.length, 0);
  function mark(...row) {
    trace.push([...row, agent.totalSocketCount, size(agent.sockets),
      size(agent.freeSockets), size(agent.requests)]);
  }
  agent.createConnection = options => {
    const id = ++count;
    mark('open', options.port, id);
    const socket = new Duplex({
      read() {},
      write(chunk, encoding, done) {
        done();
        if (chunk.toString().includes('\r\n\r\n')) {
          setImmediate(() => this.push(Buffer.from(
            'HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n')));
        }
      },
    });
    socket.localId = id;
    socket.ref = socket.unref = socket.setKeepAlive = socket.setTimeout = () => socket;
    return socket;
  };
  agent.on('free', socket => mark('free', socket.localId));
  let completed = 0;
  await new Promise((done, reject) => {
    for (const [index, port] of calls.entries()) {
      const req = http.get({ host: '127.0.0.1', port, agent }, res => {
        res.on('end', () => {
          mark('end', index);
          if (++completed === calls.length) setImmediate(done);
        });
        res.resume();
      });
      req.on('error', reject);
      req.on('socket', socket => mark('assigned', index, socket.localId, req.reusedSocket));
    }
  });
  mark('done', completed);
  console.log(JSON.stringify([maxTotalSockets, maxSockets, calls, trace]));
  agent.destroy();
}

module.exports = async () => {
  for (const calls of [[1, 2], [1, 2, 1, 2], [1, 2, 3], [1, 1, 1, 2, 2, 2]]) {
    await probe(1, 2, calls);
  }
  await probe(2, 3, [1, 1, 1, 2, 2, 2]);
};
