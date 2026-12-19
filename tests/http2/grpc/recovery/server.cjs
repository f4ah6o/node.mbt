'use strict';

const { grpc, Exchange, frame, metadata, listen } = require('./contract.cjs');
const server = new grpc.Server();
const records = [];
let firstPeer, attempts = 0;
let cancelled;
const cancellation = new Promise(resolve => { cancelled = resolve; });
server.addService(Exchange.service, {
  split(call) {
    firstPeer = call.getPeer();
    call.once('cancelled', () => {
      records.push(['cancelled', call.cancelled]);
      cancelled();
    });
    // The client cancels after the first message and before a final status.
    call.write(frame(1));
  },
  async echo(call, done) {
    await cancellation;
    attempts++;
    records.push(['attempt', attempts, call.getPeer() === firstPeer,
      call.metadata.get('grpc-previous-rpc-attempts')]);
    if (attempts === 1) {
      done({ code: grpc.status.UNAVAILABLE, details: 'temporarily busy' });
      return;
    }
    done(null, call.request, metadata('x-attempts', String(attempts)));
  },
  stop(call, done) {
    records.push(['stop', call.getPeer() === firstPeer]);
    done(null, { seq: attempts, text: 'done' });
    setImmediate(() => server.tryShutdown(err => {
      if (err) throw err;
      console.log(JSON.stringify(records));
      console.log('CLOSED');
    }));
  },
});
module.exports = server;
if (require.main === module) listen(server, process.argv[2] === 'tls');
