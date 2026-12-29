'use strict';
const tty = require('node:tty');
const { Socket } = require('node:net');
const { stdin: input, stderr: output } = process;
const tell = (...data) => process.stdout.write(JSON.stringify(data) + '\n');
function state(s) {
  return [s instanceof Socket, s.isTTY, s.fd, s.readableHighWaterMark,
          s.writableHighWaterMark, s.readable, s.writable, s._handle.hasRef(),
          tty.isatty(s._handle.fd)];
}
tell('initial', input instanceof tty.ReadStream, output instanceof tty.WriteStream,
     state(input), state(output), input.isRaw, input.rawMode, output.getWindowSize());
if (process.argv[2] === 'exit') {
  input.setRawMode(true);
  tell('raw', input.isRaw, input.rawMode);
  process.exit(7);
}
const r = tty.ReadStream(0, { readableHighWaterMark: 7 });
const w = tty.WriteStream(2);
tell('extra', state(r), state(w), w.getWindowSize());
r.destroy();
w.destroy();
let events = 0;
output.on('resize', () => {
  tell('resized', ++events, output.getWindowSize());
  output._refreshSize();
});
output.write('tty:λ', () => {
  input.setRawMode('io');
  let data = Buffer.alloc(0);
  input.on('data', chunk => {
    data = Buffer.concat([data, chunk]);
    if (data.length < 5) return;
    input.pause();
    tell('received', data.toString('hex'), input.bytesRead, input.isPaused());
    input.setRawMode(false);
    output.write('done\n', () => setImmediate(() => {
      tell('normal', input.isRaw, input.rawMode, input._handle.reading,
           output.bytesWritten, tty.isatty(0), tty.isatty(2));
    }));
  });
  tell('ready', input.isRaw, input.rawMode, output.bytesWritten);
});
