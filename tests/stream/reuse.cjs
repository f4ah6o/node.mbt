'use strict';
const { Duplex } = require('node:stream');
for (const mode of ['direct','signal']) {
  const options = { read(){}, write(chunk,encoding,done){ done(); } };
  if (mode === 'signal') options.signal = AbortSignal.abort();
  const stream = new Duplex(options);
  function record(phase,error) {
    console.log(JSON.stringify([
      mode,phase,error?.code,stream.destroyed,stream.readable,stream.writable,
      stream.closed,stream.errored?.code,stream._readableState.errorEmitted,
      stream._writableState.errorEmitted,
    ]));
  }
  stream.on('error',error => record('error',error));
  stream.on('close',() => record('close'));
  if (mode === 'direct') stream.destroy(Object.assign(new Error('dummy'), { code:'ERR_DUMMY' }));
  record('before');
  stream._undestroy();
  record('reset');
  setImmediate(() => record('later'));
}
