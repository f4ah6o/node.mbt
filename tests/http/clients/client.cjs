'use strict';

const { profile, receipt } = require('./profile.json');
const { readFileSync } = require('node:fs');
const tls = require('node:tls');
const http = require('node:http');

async function run(port, pair) {
  const secure = profile === 'undici-h2';
  const h2c = profile === 'undici-h2c' || profile === 'undici-multiplex';
  const concurrent = profile === 'undici-pipeline' || profile === 'undici-multiplex';
  const origin = (secure ? 'https' : 'http') + '://127.0.0.1:' + port;
  const watch = setTimeout(() => { throw new Error('HTTP client stalled'); }, 5200);
  let close, fetch, request, options;
  if (profile === 'node-fetch') {
    fetch = (await import('node-fetch')).default;
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    if (pair) agent.createConnection = pair;
    options = { agent };
    close = () => agent.destroy();
  } else {
    const undici = require('undici');
    const credentials = secure ? { ca: readFileSync('ca.pem'), servername: 'localhost' } : {};
    const connect = pair ? (_, ready) => {
      const socket = pair();
      if (secure) {
        const wrapped = tls.connect({ socket, ...credentials, ALPNProtocols: ['h2'] });
        wrapped.once('secureConnect', () => ready(null, wrapped));
        wrapped.once('error', ready);
        return wrapped;
      }
      if (h2c) socket.alpnProtocol = 'h2';
      setImmediate(() => ready(null, socket));
      return socket;
    } : credentials;
    const dispatcher = concurrent ? new (h2c ? undici.H2CClient : undici.Client)(origin, {
      connect, pipelining: receipt ? 5 : 4,
    }) :
      h2c ? new undici.H2CClient(origin, { connect }) :
      new undici.Agent({ connect, connections: 1, allowH2: secure });
    options = { dispatcher };
    fetch = undici.fetch;
    request = undici.request;
    close = () => dispatcher.close();
  }
  try {
    if (concurrent) return await require('./concurrent.cjs').download(options.dispatcher, h2c);
    const records = [];
    const url = origin + '/hello?name=' + encodeURIComponent('日本語');
    const header = { ...options, headers: { 'x-client': profile } };
    const hello = await (request || fetch)(url, header);
    const welcome = request ? await hello.body.json() : await hello.json();
    if (welcome[0] !== '日本語' || welcome[1] !== profile) throw new Error('incorrect request metadata');
    records.push([hello.status ?? hello.statusCode, welcome]);
    const payload = JSON.stringify({ text: 'one と two' });
    const post = await fetch(origin + '/post', {
      ...options, method: 'POST', body: payload, headers: { 'content-type': 'application/json' },
    });
    const echoed = await post.json();
    if (post.status !== 201 || echoed.bytes !== Buffer.byteLength(payload)) throw new Error('incorrect POST');
    records.push([post.status, echoed, post.headers.get('x-protocol')]);
    const bytes = Buffer.alloc(65537);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
    const chunks = [bytes.subarray(0, 101), bytes.subarray(101, 16000), bytes.subarray(16000)];
    const body = request ? new ReadableStream({
      pull(controller) {
        if (chunks.length) controller.enqueue(chunks.shift());
        else controller.close();
      },
    }) : require('node:stream').Readable.from(chunks);
    const binary = await (request ? globalThis.fetch : fetch)(origin + '/binary',
      { ...options, method: 'POST', body, duplex: 'half' });
    const received = [];
    for await (const chunk of binary.body) received.push(Buffer.from(chunk));
    const result = Buffer.concat(received);
    if (!bytes.equals(result)) throw new Error('binary mismatch');
    records.push([binary.status, result.length]);
    const redirect = await fetch(origin + '/redirect', options);
    const text = await redirect.text();
    if (!redirect.redirected || text !== 'redirect → 圧縮') throw new Error('redirect or decompression failed');
    records.push([redirect.status, redirect.redirected, text]);
    const missing = await (request ? globalThis.fetch : fetch)(origin + '/missing', options);
    records.push([missing.status, await missing.text()]);
    const last = await fetch(origin + '/stop', options);
    records.push([last.status, await last.text()]);
    console.log(JSON.stringify(records));
  } finally {
    await close();
    clearTimeout(watch);
  }
}

module.exports = run;
if (require.main === module) run(Number(process.argv[2])).then(() => console.log('CLIENT_DONE'), err => {
  console.error(err.code || err.message, err.cause?.code);
  process.exitCode = 1;
});
