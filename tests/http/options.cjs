'use strict';

const http = require('node:http');

// Leave requests in the agent queue. Constructor validation should not need
// a live socket, including for inputs which the reference accepts.
const agent = new http.Agent();
agent.maxSockets = 0;
agent.createConnection = () => { throw new Error('unexpected connection'); };
function probe(type, options) {
  try {
    if (type === 'server') http.createServer(options);
    else if (type === 'agent') new http.Agent(options);
    else {
      const request = http.request({ host: '127.0.0.1', agent, ...options });
      request.on('error', error => { throw error; });
      request.destroy();
    }
    return 'accepted';
  } catch (error) {
    if (!error.code) throw error;
    return [error.name, error.code];
  }
}
module.exports = async function run() {
  const common = ['insecureHTTPParser', 'joinDuplicateHeaders', 'maxHeaderSize', 'uniqueHeaders', 'highWaterMark'];
  const fields = {
    server: [...common, 'requireHostHeader', 'rejectNonStandardBodyWrites', 'shouldUpgradeCallback', 'optimizeEmptyRequests',
      'connectionsCheckingInterval', 'requestTimeout', 'headersTimeout', 'keepAliveTimeout', 'keepAliveTimeoutBuffer'],
    client: [...common, 'method', 'setHost', 'setDefaultHeaders', 'host', 'hostname', 'port', 'path',
      'timeout', 'signal', 'headers'],
    agent: ['agentKeepAliveTimeoutBuffer', 'maxTotalSockets', 'maxSockets', 'maxFreeSockets', 'keepAlive',
      'keepAliveMsecs', 'scheduling'],
  };
  for (const [type, names] of Object.entries(fields)) {
    for (const name of names) {
      const values = [null, 0, -1, 1.5, 'wrong', {}, []];
      console.log(JSON.stringify([type, name, values.map(value => probe(type, { [name]: value }))]));
    }
  }
  await new Promise(resolve => setImmediate(resolve));
  agent.destroy();
  const { exchange } = require('./duplex.cjs');
  const records = [];
  const server = http.createServer({ optimizeEmptyRequests: true }, (req, res) => {
    const row = [req.method, req.url, req._dumped, req.readableEnded, req.destroyed, req.closed, req.aborted];
    records.push(row);
    for (const event of ['data', 'end', 'close']) req.on(event, () => row.push(event));
    if (req.readableEnded) res.end('empty');
    else req.on('end', () => res.end('received'));
  });
  const result = await exchange(server, [
    'GET /first HTTP/1.1\r\nHost: localhost\r\n\r\nPOST /second HTTP/1.1\r\nHost: localhost\r\n\r\n',
    'GET /explicit HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n',
    'POST /body HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n',
    '3\r\nabc\r\n0\r\n\r\n',
  ]);
  await new Promise(setImmediate);
  console.log(JSON.stringify([records, (result.toString().match(/HTTP\/1\.1 200 OK/g) || []).length]));
};
