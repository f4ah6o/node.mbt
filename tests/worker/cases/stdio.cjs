const { Worker, isMainThread } = require('worker_threads');
if (isMainThread) {
  const worker = new Worker(__filename, { stdin: true, stdout: true, stderr: true });
  let out = '', err = '';
  worker.stdout.on('data', x => out += x);
  worker.stderr.on('data', x => err += x);
  worker.on('exit', code => console.log(JSON.stringify({ code, out, err })));
  worker.stdin.end('abc');
} else {
  let input = '';
  process.stdin.on('data', data => input += data);
  process.stdin.on('end', () => {
    console.log(input.toUpperCase());
    console.error('diagnostic');
  });
}
