'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const print = value => console.log(JSON.stringify(value));
async function run() {
  const fd = fs.openSync('data', 'w+');
  const src = Buffer.from('_ABCDE_');
  print(fs.writeSync(fd, src, 1, 5, 0));
  const view = Buffer.alloc(10, 0x2e).subarray(1, 7);
  print([fs.readSync(fd, view, 1, 3, 1), view.toString()]);
  print(fs.writeSync(fd, '🌙', 5, 'utf8'));
  print([fs.fstatSync(fd).size, typeof fs.fstatSync(fd, { bigint: true }).size]);
  const a = new Uint8Array(2);
  const b = new Uint8Array(4);
  print([fs.readvSync(fd, [a, b], 0), [...a], [...b]]);
  fs.ftruncateSync(fd, 5);
  print([fs.readFileSync(fd).toString(), fs.fstatSync(fd).size]);
  await new Promise((resolve, reject) => {
    fs.write(fd, Buffer.from('!'), 0, 1, 5, (err, count, buf) => {
      if (err) return reject(err);
      print([count, buf.toString()]);
      fs.read(fd, view, { offset: 2, length: 3, position: 3 }, (err, n, out) => {
        if (err) return reject(err);
        print([n, out === view, out.toString()]);
        resolve();
      });
    });
  });
  fs.closeSync(fd);
  const handle = await fsp.open('data', 'r+');
  const out = Buffer.alloc(5, 0x2d);
  const r = await handle.read(out, 1, 3, 0);
  print([r.bytesRead, r.buffer === out, out.toString()]);
  const w = await handle.writev([Buffer.from('12'), Buffer.from('34')], 1);
  print([w.bytesWritten, w.buffers.length]);
  await handle.sync();
  const pending = handle.readFile('utf8');
  const closing = handle.close();
  print(await pending);
  await closing;
  await handle.close();
  try { await handle.readFile(); } catch (err) { print([handle.fd, err.code, err.syscall]); }
  const next = await fsp.open('data', 'a');
  await fsp.appendFile(next, '+');
  await next.close();
  print(await fsp.readFile('data', 'utf8'));
  console.log('done');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
