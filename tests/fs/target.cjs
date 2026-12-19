'use strict';
const fs = require('node:fs');
const print = data => console.log(JSON.stringify(data));
async function run() {
  fs.writeFileSync('file', 'hello');
  for (const make of [buf => buf.subarray(1), buf => new DataView(buf.buffer, buf.byteOffset + 1, 6)]) {
    const buf = Buffer.alloc(8, 0x2e);
    const content = fs.readFileSync('file', { buffer: make(buf) });
    print([buf.toString(), content.toString(), content.buffer === buf.buffer]);
  }
  const out = Buffer.alloc(7, 0x2e);
  const read = await fs.promises.readFile('file', { buffer: out });
  print([read.length, read.buffer === out.buffer, out.toString()]);
  const callback = await new Promise((resolve, reject) => {
    fs.readFile('file', { buffer(size) { return Buffer.alloc(size + 2); } },
      (err, val) => err ? reject(err) : resolve(val));
  });
  print(callback.toString());
  for (const buffer of [null, Buffer.alloc(4), () => Buffer.alloc(4)]) {
    try { await fs.promises.readFile('file', { buffer }); }
    catch (err) { print(err.code); }
  }
  console.log('done');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
