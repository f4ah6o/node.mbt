'use strict';
const { spawnSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
writeFileSync('observe.cjs', `
  process.on('unhandledRejection', reason => console.log('reject', reason));
  process.on('uncaughtException', (reason, origin) =>
    console.log('uncaught', origin, reason instanceof Error ? reason.message : reason));
`);
for (const source of ['await Promise.reject(undefined)', 'await Promise.reject(null)',
                      'await Promise.reject(37)', 'await Promise.reject(new Error("test"))',
                      'throw new Error("sync")', 'throw {}']) {
  writeFileSync('entry.mjs', source);
  const r = spawnSync(process.execPath, ['--unhandled-rejections=none', '-r', './observe.cjs',
                                         'entry.mjs'], { encoding: 'utf8', env: {} });
  console.log(JSON.stringify([source, r.status, r.signal, r.stdout, r.stderr]));
}
