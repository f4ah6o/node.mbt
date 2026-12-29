'use strict';

const http = require('node:http');

async function probe(mode) {
  let peer;
  const server = http.createServer((req, res) => {
    peer = req.socket;
    res.writeHead(200, { 'Content-Length': 16 });
    res.write('prefix');
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const rows = [];
  const reason = new Error('local cause');
  await new Promise(done => {
    let reqClosed = false, resClosed = false, actual;
    function check() { if (reqClosed && resClosed) done(); }
    const req = http.get({ host: '127.0.0.1', port: server.address().port, agent: false }, res => {
      res.on('aborted', () => rows.push(['aborted', req.destroyed, res.aborted]));
      res.on('error', err => rows.push(['error', err.code, err.message, res.errored === err,
        err === reason, err.cause === actual, Object.getOwnPropertyDescriptor(err, 'cause')?.enumerable,
        Object.hasOwn(err, 'cause')]));
      res.on('close', () => {
        rows.push(['response close', res.complete]);
        resClosed = true;
        check();
      });
      res.once('data', data => {
        rows.push(['data', String(data)]);
        if (mode === 'emit') req.socket.emit('error', reason);
        if (mode === 'socket') req.socket.destroy(reason);
        if (mode === 'request') req.destroy(reason);
        if (mode === 'reset') peer.resetAndDestroy();
        if (mode === 'close') req.socket.destroy();
        if (mode === 'ended') peer.end();
      });
    });
    req.on('error', err => {
      actual = err;
      rows.push(['request error', err === reason, err.code, err.syscall]);
    });
    req.on('close', () => {
      rows.push(['request close', req.destroyed]);
      reqClosed = true;
      check();
    });
  });
  await new Promise(done => server.close(done));
  console.log(JSON.stringify([mode, rows]));
}

module.exports = async () => {
  for (const mode of ['emit', 'socket', 'request', 'reset', 'close', 'ended']) await probe(mode);
};
