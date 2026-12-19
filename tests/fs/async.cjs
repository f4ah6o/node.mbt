'use strict';
const fs = require('fs');
const fsp = require('node:fs/promises');
const calls = [];
const print = value => console.log(JSON.stringify(value));
let sync = true;
let checks = 0;
const read = file => new Promise((resolve, reject) => {
  fs.readFile(file, function(err, data) {
    if (sync) return reject(new Error('synchronous fs callback'));
    checks++;
    if (err) resolve([arguments.length, err.code, err.errno, err.syscall, err.path]);
    else resolve([arguments.length, Buffer.isBuffer(data), data.length, data[0], data[data.length - 1]]);
  });
});
const watchdog = setTimeout(() => { throw new Error('unref timer retained the process'); }, 20000);
watchdog.unref();
process.on('exit', () => print(['exit', checks]));
process.nextTick(() => calls.push('nextTick'));
Promise.resolve().then(() => calls.push('promise'));
queueMicrotask(() => calls.push('microtask'));
async function run() {
  const first = read('not-found');
  const bytes = Buffer.alloc(1050123, 0x72);
  bytes[0] = 255;
  bytes[bytes.length - 1] = 0;
  await new Promise((resolve, reject) => fs.writeFile('alpha', bytes, err => err ? reject(err) : resolve()));
  print(calls);
  print(await first);
  await fsp.writeFile('beta', 'B');
  await fsp.appendFile('beta', '🌙');
  const jobs = Array.from({ length: 18 }, (_, i) =>
    i % 3 === 0 ? read('alpha') : i % 3 === 1 ? read('beta') : read('missing-' + i));
  const results = await Promise.all(jobs);
  print(results);
  print([await fs.promises.readFile('beta', 'utf8'), (await fsp.readFile('alpha')).equals(bytes)]);
  const failed = await Promise.allSettled([fsp.readFile('none'), fsp.stat('none'), fsp.access('none')]);
  print(failed.map(x => [x.status, x.reason?.code, x.reason?.syscall]));
  print(await new Promise(resolve => fs.exists('beta', resolve)));
  console.log('done');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
sync = false;
