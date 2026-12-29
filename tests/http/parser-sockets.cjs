'use strict';

const http = require('node:http');
const { HTTPParser } = require('node:_http_common');

module.exports = async () => {
  const trace = { server: [], client: [] };
  const closed = [];
  function watch(side, socket, outgoing) {
    const parser = socket.parser;
    const rows = trace[side];
    function mark(stage, incoming) {
      rows.push([stage, parser instanceof HTTPParser, socket.parser === parser,
        parser?.socket === socket, parser?.incoming === incoming, parser?.outgoing === (outgoing || null),
        outgoing?.parser === parser, parser?.maxHeaderPairs, parser?.joinDuplicateHeaders,
        parser?.getCurrentBuffer?.().length > 0]);
    }
    mark('attached', null);
    if (parser) {
      const free = parser.free;
      parser.free = function () { mark('free', null); return free.call(this); };
    }
    closed.push(new Promise(done => socket.once('close', () => {
      mark('close', null);
      done();
    })));
    return mark;
  }
  const server = http.createServer({ joinDuplicateHeaders: true }, (req, res) => {
    const parser = req.socket.parser;
    trace.server.push(['req', parser?.incoming === req, req.parser === parser,
      parser?.getCurrentBuffer().length > 0]);
    req.on('end', () => {
      trace.server.push(['end', parser?.incoming === req]);
      res.end('body');
    });
    req.resume();
  });
  server.maxHeadersCount = 13;
  server.on('connection', socket => watch('server', socket));
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  await new Promise((done, reject) => {
    let mark;
    const req = http.request({
      host: '127.0.0.1', port: server.address().port, method: 'POST', agent: false,
      joinDuplicateHeaders: true,
    }, res => {
      mark('res', res);
      res.on('data', () => mark('data', res));
      res.on('end', () => {
        mark('end', res);
        server.close(done);
      });
    });
    req.maxHeadersCount = 17;
    req.on('socket', socket => { mark = watch('client', socket, req); });
    req.on('error', reject);
    req.on('close', () => mark('req-close', null));
    req.end('test');
  });
  await Promise.all(closed);
  console.log(JSON.stringify(trace));
};
