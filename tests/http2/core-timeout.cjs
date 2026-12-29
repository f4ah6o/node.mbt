'use strict';

const h2 = require('node:http2');
const { once } = require('node:events');
function inspectTimer(target) {
  const results = [];
  const callback = () => {
    throw new Error('unexpected timeout');
  };
  for (const [ms, cb] of [
    [2000, callback],
    [1000.5, undefined],
    [0, callback],
    [0, null],
    [3000, false],
    [undefined],
    [NaN],
    [-1],
    ['100'],
    [0],
  ]) {
    let result;
    try {
      result = target.setTimeout(ms, cb) === target;
    } catch (e) {
      result = [e.name, e.code, e.message];
    }
    results.push([String(ms), result, String(target.timeout), target.listenerCount('timeout')]);
  }
  return results;
}
(async () => {
  const server = h2.createServer((req, res) => {
    req.resume();
    const results = [inspectTimer(req.stream.session), inspectTimer(req.stream)];
    const socket = req.socket;
    results.push(
      socket.setTimeout(1700) === req.stream.session,
      req.stream.session.timeout,
      req.stream.timeout,
    );
    socket.setTimeout(0);
    req.stream.on('close', () => {
      results.push(req.stream.destroyed, req.stream.setTimeout(-1) === req.stream);
      console.log(JSON.stringify(results));
    });
    res.end('ok');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = h2.connect('http://127.0.0.1:' + server.address().port);
  const req = client.request();
  req.resume();
  await once(req, 'close');
  client.close();
  await once(client, 'close');
  await new Promise((resolve) => server.close(resolve));
  console.log('closed');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
