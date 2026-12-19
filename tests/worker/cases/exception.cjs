const { Worker } = require('worker_threads');
const bad = new Worker("throw Object.assign(new TypeError('bad value'), { code: 'ERR_SAMPLE' });", { eval: true });
bad.on('error', err => console.log(err instanceof TypeError, err.name, err.message, err.code));
bad.on('exit', code => {
  console.log('bad', code);
  const exit = new Worker('process.exit(7)', { eval: true });
  exit.on('exit', status => console.log('explicit', status));
});
