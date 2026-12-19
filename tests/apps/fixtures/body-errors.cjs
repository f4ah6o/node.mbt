'use strict';
const { createServer } = require('node:http');
const { exchange } = require('./duplex.cjs');

async function main() {
  const kind = process.argv[2];
  let app, server;
  if (kind === 'express') {
    const express = require('express');
    app = express();
    app.use(express.json({ limit: 128 }));
    app.post('/messages', (req, res) => res.status(201).json(req.body));
    app.use((error, req, res, next) => res.status(error.status || 500).json({ code: error.type }));
    server = createServer(app);
  } else {
    app = require('fastify')({ bodyLimit: 128 });
    app.post('/messages', async (req, reply) => reply.code(201).send(req.body));
    await app.ready();
    server = app.server;
  }
  const inputs = [
    ['application/json', '{"x":'],
    [kind === 'express' ? 'application/json; charset=iso-8859-1' : 'application/x-test', '{}'],
    ['application/json', JSON.stringify({ text: 'x'.repeat(256) })],
    ['application/json', '{"recovered":true}'],
  ];
  try {
    for (const [type, input] of inputs) {
      const body = Buffer.from(input);
      const header = 'POST /messages HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Type: ' +
        type + '\r\nContent-Length: ' + body.length + '\r\n\r\n';
      const response = (await exchange(server, [header, body.subarray(0, 2), body.subarray(2)])).toString();
      const status = Number(response.split(' ')[1]);
      const parsed = JSON.parse(response.slice(response.indexOf('\r\n\r\n') + 4));
      console.log(JSON.stringify([status, parsed.code ?? parsed.recovered]));
    }
  } finally {
    if (kind === 'fastify') await app.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
