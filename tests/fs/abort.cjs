'use strict';
const fs = require('node:fs');
const print = data => console.log(JSON.stringify(data));
fs.writeFileSync('file', Buffer.alloc(1050003, 42));
let calls = 0;
const read = signal => new Promise(resolve => {
  fs.readFile('file', { signal }, err => { calls++; resolve([err?.name, err?.code]); });
});
async function run() {
  const already = AbortSignal.abort();
  print(await read(already));
  const ctrl = new AbortController();
  const pending = read(ctrl.signal);
  process.nextTick(() => ctrl.abort());
  print(await pending);
  try { await fs.promises.writeFile('aborted', 'bad', { signal: already }); }
  catch (err) { print([err.name, err.code, fs.existsSync('aborted')]); }
  try { await fs.promises.readFile('file', { signal: already }); }
  catch (err) { print([err.name, err.code]); }
  const data = await fs.promises.readFile('file');
  print([data.length, data[0], calls]);
  console.log('done');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
