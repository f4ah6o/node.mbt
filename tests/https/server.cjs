'use strict';
const https = require('node:https');
const fs = require('node:fs');
function create(listen) {
  const sessions = new WeakMap();
  let count = 0;
  const server = https.createServer({
    key: fs.readFileSync('server.key'), cert: fs.readFileSync('server.pem'),
  }, (req, res) => {
    if (!req.socket.encrypted) throw new Error('expected a TLS socket');
    if (!sessions.has(req.socket)) sessions.set(req.socket, ++count);
    res.setHeader('x-connection', String(sessions.get(req.socket)));
    res.setHeader('x-method', req.method);
    if (req.url === '/echo') {
      res.statusCode = 201;
      req.pipe(res);
    } else if (req.url === '/stop') {
      res.setHeader('connection', 'close');
      res.end('done');
      if (listen) server.close(() => console.log('CLOSED'));
    } else {
      res.end(req.url);
    }
  });
  server.on('error', err => { console.error('LISTEN_ERROR ' + err.code); process.exitCode = 1; });
  if (listen) server.listen(0, '127.0.0.1', () => console.log('LISTEN ' + server.address().port));
  return server;
}
module.exports = create;
if (require.main === module) create(true);
