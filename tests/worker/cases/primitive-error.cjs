const { Worker } = require('worker_threads');
const values = ['null', 'false', '123', 'undefined', '42n', '"msg"', 'Symbol.for("key")'];
Promise.all(values.map(source => new Promise(resolve => {
  const worker = new Worker('throw ' + source, { eval: true });
  let value;
  worker.on('error', err => {
    value = [typeof err, typeof err === 'symbol' ? Symbol.keyFor(err) : String(err)];
  });
  worker.on('exit', code => resolve([value, code]));
}))).then(rows => console.log(JSON.stringify(rows)));
