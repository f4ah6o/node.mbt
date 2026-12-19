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
    server: [...common, 'requireHostHeader', 'rejectNonStandardBodyWrites', 'shouldUpgradeCallback',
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
};
