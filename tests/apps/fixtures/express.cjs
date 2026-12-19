'use strict';
const app = require('./routes.cjs');
app.get('/stop', (req, res) => {
  res.once('finish', () => server.close(() => console.log('closed')));
  res.send('closing');
});
const server = app.listen(0, '127.0.0.1', error => {
  if (error) throw error;
  console.log('LISTEN', server.address().port);
});
