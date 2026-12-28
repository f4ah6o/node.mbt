'use strict';
const { spawnSync, execFile } = require('node:child_process');
const args = ['-e', 'process.stdout.write(Buffer.alloc(2 * 1024 * 1024, 65))'];

(async () => {
  for (const value of ['missing', undefined, null, 0, 1, 1024 * 1024, Infinity]) {
    const options = value === 'missing' ? {} : { maxBuffer: value };
    const r = spawnSync(process.execPath, args, options);
    // Pipe read sizes vary. The synchronous case returns the entire last
    // chunk on ENOBUFS, while execFile truncates to the exact limit.
    console.log(JSON.stringify(['sync', String(value), r.error?.code, r.signal, r.status,
      r.error ? r.stdout.length > value || r.stdout.length > 1024 * 1024 : r.stdout.length]));
    await new Promise(resolve => execFile(process.execPath, args, options, (err, out) => {
      console.log(JSON.stringify(['async', String(value), err?.code, out.length]));
      resolve();
    }));
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
