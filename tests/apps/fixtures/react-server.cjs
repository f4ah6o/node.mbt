'use strict';
const express = require('express');
const { createServer } = require('node:http');
const { createElement: h } = require('react');
const { renderToPipeableStream } = require('react-dom/server');

const app = express();
const server = createServer(app);
app.use(express.json());
function render(res, title, value) {
  res.type('html');
  const html = h('main', null, h('h1', null, title), h('output', null, value));
  const stream = renderToPipeableStream(html, {
    onShellReady() { stream.pipe(res); },
    onShellError() { res.status(500).end('render failed'); },
  });
}
app.get('/scale/:value', (req, res) => {
  render(res, '積', Number(req.params.value) * Number(req.query.by));
});
app.post('/messages', (req, res) => {
  render(res.status(201), req.body.text, req.body.tags.length);
});
app.get('/stop', (_req, res) => {
  res.once('finish', () => server.close(() => console.log('closed')));
  res.send('closing');
});
app.use((_req, res) => { render(res.status(404), 'ページなし', 404); });
if (process.argv[2] === 'wire') {
  require('./wire.cjs')(server).catch(error => { console.error(error); process.exitCode = 1; });
} else {
  server.listen(0, '127.0.0.1', () => console.log('LISTEN', server.address().port));
}
