'use strict';

const { Duplex } = require('node:stream');
const output = new Duplex({
  highWaterMark: 256,
  read() {},
  write(data, encoding, done) { setImmediate(done); },
});
const bytes = Buffer.alloc(1024);
output.on('drain', () => console.log('drain', output.writableLength, output.writableNeedDrain));
function send() {
  const ok = output.write(bytes);
  console.log(output.writableHighWaterMark, output.writableLength, ok, output.writableNeedDrain);
}
send();
output._writableState.highWaterMark = 32768;
send();
setImmediate(() => setImmediate(() => {
  send();
  output._writableState.highWaterMark = 1024;
  send();
}));
