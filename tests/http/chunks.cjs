'use strict';

const { ServerResponse } = require('node:http');
const { Writable } = require('node:stream');

async function exercise(mode, highWaterMark) {
  const events = [], wire = [];
  const res = new ServerResponse({ method: 'GET', httpVersionMajor: 1, httpVersionMinor: 1, headers: {} });
  const socket = new Writable({
    highWaterMark, decodeStrings: mode !== 'utf8',
    write(chunk, enc, callback) { wire.push(Buffer.from(chunk)); callback(); },
  });
  res.sendDate = false;
  if (mode !== 'queued') res.assignSocket(socket);
  function mark(label) {
    events.push([label, res.writableCorked, res.writableLength, res.writableNeedDrain]);
  }
  res.on('drain', () => mark('drain'));
  res.on('finish', () => mark('finish'));
  if (['corked', 'nested', 'queued', 'destroy'].includes(mode)) res.cork();
  if (mode === 'nested') res.cork();
  for (const chunk of ['a', 'あ', '', Buffer.from('X')]) {
    mark(res.write(chunk, err => events.push([String(chunk), err?.code])));
  }
  if (['corked', 'nested', 'queued'].includes(mode)) res.uncork();
  if (mode === 'queued') res.assignSocket(socket);
  mark('written');
  if (['next-tick', 'nested', 'utf8'].includes(mode)) await new Promise(setImmediate);
  mark('before-end');
  if (mode === 'destroy') res.destroy();
  else res.end('!', () => mark('end'));
  mark('after-end');
  await new Promise(setImmediate);
  // Compare the raw chunk sizes, payloads and terminal frame.
  console.log(JSON.stringify([mode, highWaterMark, events, Buffer.concat(wire).toString()]));
  socket.destroy();
}

async function abort(mode, fixed) {
  const events = [];
  const res = new ServerResponse({ method: 'GET', httpVersionMajor: 1, httpVersionMinor: 1, headers: {} });
  res.assignSocket(new Writable({
    write(data, enc, done) { events.push(['sent', data.toString()]); done(); },
  }));
  res.sendDate = false;
  if (fixed) res.setHeader('content-length', '8');
  if (mode === 'manual') res.cork();
  if (mode === 'headers') res.flushHeaders();
  res.on('close', () => events.push('close'));
  res.write('abcd', err => events.push(['write', err?.code]));
  events.push([res.writableCorked, res.writableLength]);
  res.destroy();
  events.push([res.writableCorked, res.writableLength]);
  await new Promise(setImmediate);
  events.push([res.writableCorked, res.writableLength]);
  console.log(JSON.stringify(['abort', mode, fixed, events]));
}

module.exports = async function chunks() {
  for (const mode of ['next-tick', 'corked', 'nested', 'same-tick', 'utf8', 'queued', 'destroy']) {
    for (const hwm of [80, 144]) await exercise(mode, hwm);
  }
  for (const mode of ['manual', 'auto', 'headers']) {
    for (const fixed of [true, false]) await abort(mode, fixed);
  }
};
