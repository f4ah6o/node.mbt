'use strict';

const http = require('node:http');
const express = require('express');
const { createWriteStream, promises: fs } = require('node:fs');
const { pipeline } = require('node:stream/promises');
const { resolve } = require('node:path');

function start(listen) {
  const app = express();
  const server = http.createServer(app);
  const file = resolve('public', 'asset.bin');
  const requests = [];
  let connections = 0;
  server.on('connection', () => connections++);
  app.use((req, res, next) => {
    res.on('finish', () => requests.push([req.method, req.originalUrl, res.statusCode, connections]));
    next();
  });
  app.use('/files', express.static('public', { maxAge: '10m' }));
  app.get('/download', (req, res) => res.download(file, 'データ.bin'));
  app.put('/asset', async (req, res) => {
    await pipeline(req, createWriteStream('replacement.bin', { highWaterMark: 8192 }));
    await fs.utimes('replacement.bin', 1735776000, 1735776000);
    await fs.rename('replacement.bin', file);
    res.sendStatus(204);
  });
  app.get('/stop', (req, res) => {
    res.once('finish', () => {
      console.log(JSON.stringify(requests));
      if (listen) server.close(() => console.log('CLOSED'));
    });
    res.send('done');
  });
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    res.status(err.status || 500).end(String(err.status || 500));
  });
  if (listen) {
    server.on('error', err => {
      console.error('LISTEN_ERROR', err.code);
      process.exitCode = 1;
    });
    server.listen(0, '127.0.0.1', () => console.log('LISTEN', server.address().port));
  }
  return server;
}

module.exports = start;
if (require.main === module) start(true);
