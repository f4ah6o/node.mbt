'use strict';
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const agent = new https.Agent({ keepAlive: true, maxSockets: 1 });
const server = https.createServer();
const defaults = { host: 'localhost', port: 443 };
const ca = Buffer.from('test CA 1');
const other = Buffer.from('test CA 2');
const name = data => agent.getName({ ...defaults, ...data });
const stable = name({ ca });
ca[0] = 1;
const changed = name({ ca });
// Compare only identity changes. Pool keys must not appear in the output.
const pfx = [{ buf: Buffer.from([1, 2, 3]), passphrase: Buffer.from([5, 6, 7]) }];
const initialBundle = name({ pfx });
const copy = name({ pfx: [{ buf: Buffer.from([1, 2, 3]), passphrase: Buffer.from([5, 6, 7]) }] });
pfx[0].buf[0]++;
const nextBundle = name({ pfx });
pfx[0].passphrase[0]++;
const nextPassword = name({ pfx });
function code(fn) { try { fn(); return null; } catch (err) { return err.code; } }
console.log(JSON.stringify({
  exports: Object.keys(https).sort(),
  agent: [agent instanceof http.Agent, agent.defaultPort, agent.protocol, agent.maxSockets,
    agent.keepAlive, https.globalAgent.keepAlive],
  server: [server instanceof tls.Server, server instanceof http.Server,
    server.keepAliveTimeout, server.requestTimeout, server.headersTimeout, server.timeout],
  defaults: [name({}), name({ servername: 'localhost' }), name({ servername: 'another.test' })],
  pools: [stable !== changed, changed === name({ ca }), changed !== name({ ca: other }),
    name({ minVersion: 'TLSv1.2' }) !== name({ minVersion: 'TLSv1.3' }),
    name({ ALPNProtocols: ['http/1.1'] }) !== name({ ALPNProtocols: ['h2'] }),
    name({ key: Buffer.from('dummy-a') }) !== name({ key: Buffer.from('dummy-b') })],
  pfx: [initialBundle === copy, initialBundle !== nextBundle, nextBundle !== nextPassword],
  protocol: code(() => https.request('http://example.test/')),
}));
