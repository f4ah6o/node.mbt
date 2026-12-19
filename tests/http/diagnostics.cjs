'use strict';

const http = require('node:http');
const { Duplex } = require('node:stream');
const { AsyncLocalStorage } = require('node:async_hooks');
const dc = require('node:diagnostics_channel');
const { exchange } = require('./duplex.cjs');

module.exports = async function run() {
  const events = [];
  const context = new AsyncLocalStorage();
  let client, origin, response;
  for (const name of ['client.request.created', 'client.request.start', 'client.request.error',
    'client.response.finish', 'server.response.created', 'server.request.start', 'server.response.finish']) {
    dc.subscribe('http.' + name, message => {
      const row = [name, Object.keys(message).sort()];
      if (name === 'client.request.created') client = message.request;
      if (name.startsWith('client.')) row.push(message.request === client, !!message.request.socket);
      if (message.error) row.push(message.error instanceof Error);
      if (name === 'client.response.finish') row.push(message.response.complete);
      if (name === 'server.response.created') response = message.response;
      if (name === 'server.request.start') context.enterWith(message);
      if (message.server) {
        row.push(message.server === origin, message.request.socket === message.socket,
          message.response === response, context.getStore()?.request === message.request);
      }
      events.push(row);
    });
  }
  const host = '127.0.0.1';
  origin = http.createServer((req, res) => {
    res.sendDate = false;
    setTimeout(() => res.end('ok'), 1);
  });
  await exchange(origin, ['GET / HTTP/1.1\r\nHost: local.test\r\nConnection: close\r\n\r\n']);
  await new Promise(resolve => {
    http.get({ host, createConnection(options, cb) {
      setImmediate(() => cb(new Error('synthetic connection failure')));
    } }).on('error', resolve);
  });
  const socket = new Duplex({
    read() {},
    write(data, encoding, callback) {
      callback();
      setImmediate(() => socket.push(Buffer.from(
        'HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\nok')));
    },
  });
  socket.setTimeout = () => socket;
  await new Promise((resolve, reject) => {
    http.get({ host, createConnection: () => socket }, res => {
      res.resume();
      res.once('end', resolve);
    }).on('error', reject);
  });
  console.log(JSON.stringify(events));
};
