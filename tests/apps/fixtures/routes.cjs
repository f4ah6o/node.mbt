'use strict';
const express = require('express');
const app = express();
app.use(express.json());
app.get('/scale/:value', (req, res) => {
  res.json({ result: Number(req.params.value) * Number(req.query.by) });
});
app.post('/messages', (req, res) => {
  res.status(201).json({ text: req.body.text, length: req.body.tags.length });
});
module.exports = app;
