'use strict';

const { grpc, Exchange, frame, check, metadata, credentials } = require('./contract.cjs');
const records = [];
const server = new grpc.Server();
const secure = process.argv[2] === 'tls';
const trailer = () => metadata('x-complete', 'yes');
const handlers = {
  echo(call, done) {
    const auth = call.getAuthContext();
    if (secure && (auth.transportSecurityType !== 'ssl' || !auth.sslPeerCertificate?.raw)) {
      throw new Error('expected an authenticated TLS client');
    }
    if (!call.request.seq) {
      records.push(['invalid']);
      return done({ code: grpc.status.INVALID_ARGUMENT, details: 'seq required', metadata: trailer() });
    }
    const input = call.metadata.get('x-value-bin')[0];
    records.push(['echo', check(call.request, frame(1)), input.toString('hex')]);
    call.sendMetadata(metadata('x-response-bin', Buffer.from(input).reverse()));
    done(null, { ...call.request, text: call.request.text.toUpperCase() + '!' }, trailer());
  },
  join(call, done) {
    const chunks = [];
    call.on('data', chunk => chunks.push(chunk));
    call.on('end', () => {
      records.push(['join', chunks.map(chunk => chunk.seq)]);
      done(null, { seq: chunks.length, text: chunks.map(chunk => chunk.text).join(' '),
        data: Buffer.concat(chunks.map(chunk => chunk.data)) }, trailer());
    });
  },
  split(call) {
    const count = call.request.seq;
    records.push(['split', count]);
    for (let i = 1; i <= count; i++) call.write(frame(i));
    call.end();
  },
  chat(call) {
    const messages = [];
    call.on('data', chunk => {
      messages.push(chunk.seq);
      call.write({ seq: chunk.seq, text: '返信 ' + chunk.text, data: Buffer.from(chunk.data).reverse() });
    });
    call.on('end', () => { records.push(['chat', messages]); call.end(); });
  },
  stop(call, done) {
    records.push(['stop']);
    done(null, { seq: records.length, text: 'done' });
    setImmediate(() => server.tryShutdown(err => {
      if (err) throw err;
      console.log(JSON.stringify(records));
      console.log('CLOSED');
    }));
  },
};
server.addService(Exchange.service, handlers);
module.exports = server;
if (require.main === module) server.bindAsync('127.0.0.1:0', credentials(secure, true), (err, port) => {
  if (err) {
    const code = err.message.match(/EPERM|EACCES/)?.[0] || err.code || err.name;
    console.error('LISTEN_ERROR', code);
    process.exitCode = 1;
    return;
  }
  console.log('LISTEN', port);
});
