'use strict';
const { Writable } = require('node:stream');
const { Socket } = require('node:net');
function view(s) {
  return [s.constructor.name, s.readable, s.writable, s.destroyed, s.closed, s.fd, s.isTTY,
    s._type, s._isStdio, s.autoClose, s.writableHighWaterMark, s instanceof Socket,
    s instanceof Writable, s.allowHalfOpen, s.pending, s.readyState, s.bytesWritten];
}
const output = process.stdout;
const events = [view(output), view(process.stderr)];
output.on('close', () => events.push('close'));
output.destroy();
events.push(view(output));
const accepted = output.write('41', 'hex', (...args) => events.push(['callback', args]));
events.push(accepted, view(output));
setImmediate(() => {
  events.push(view(output));
  process.stderr.write(JSON.stringify(events));
});
