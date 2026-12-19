'use strict';

const { ServerResponse } = require('node:http');
const { Writable } = require('node:stream');

async function exercise(mode) {
  const events = [];
  const res = new ServerResponse({ method: 'GET', httpVersionMajor: 1, httpVersionMinor: 1, headers: {} });
  const socket = new Writable({
    write(data, encoding, callback) {
      callback(mode === 'write-failed' ? new Error('broken') : null);
    },
  });
  function record(label) {
    return err => {
      events.push([label, err?.code ?? err?.message, res.finished, res.destroyed,
        res.writableFinished, res.writableNeedDrain, res.closed]);
    };
  }
  socket.on('error', record('socket-error'));
  res.assignSocket(socket);
  for (const name of ['finish', 'error', 'close']) res.on(name, record(name));

  if (mode === 'destroy-only') {
    res.destroy();
  } else {
    if (mode === 'retained-socket') res.destroyed = true;
    res.end('ok', err => {
      record('end')(err);
      res.end(record('end-from-callback'));
      if (mode === 'retained-socket') res.write('again', record('again'));
    });
    res.end(record('second-end'));
    if (mode === 'close') res.destroy();
    if (mode === 'close-error') res.destroy(new Error('closed'));
    if (mode === 'finished') res.destroyed = true;
  }
  if (mode !== 'write-failed' && mode !== 'retained-socket') {
    events.push(res.write('late', record('late')));
    for (const value of [null, 42]) {
      try { res.write(value); }
      catch (err) { events.push(err.code); }
    }
  }
  record('sync')();
  await new Promise(setImmediate);
  record('tick')();
  console.log(JSON.stringify([mode, events]));
  socket.destroy();
}

module.exports = async function finish() {
  for (const mode of ['ok', 'close', 'close-error', 'finished', 'destroy-only', 'write-failed', 'retained-socket']) {
    await exercise(mode);
  }
};
