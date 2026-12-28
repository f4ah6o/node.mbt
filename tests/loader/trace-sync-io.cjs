'use strict';

// The exact file names, source columns and internal frames belong to the
// engine. Observe each diagnostic's location in the turn, its public method,
// and the user's frame. Keep anything else on stderr as a test failure.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

if (process.argv[2] === 'observe') {
  process.on('warning', () => console.log('warning event'));
  function observe(label, fn) {
    process.stderr.write('@' + label + '\n');
    fn();
  }
  const stat = () => fs.statSync(__filename);
  const fill = () => crypto.randomFillSync(new Uint8Array(1));
  observe('entry', stat);
  process.nextTick(() => observe('tick', stat));
  Promise.resolve().then(() => observe('microtask', fill));
  setImmediate(function userTurn() {
    Error.stackTraceLimit = 0;
    Error.prepareStackTrace = () => { throw new Error('unexpected hook'); };
    observe('immediate', stat);
    observe('empty', () => crypto.randomFillSync(new Uint8Array()));
    observe('random', fill);
    observe('read', () => fs.readFileSync(__filename));
    observe('text', () => fs.readFileSync(__filename, 'utf8'));
    observe('write', () => fs.writeFileSync('result.txt', 'message'));
    observe('hash', () => crypto.hash('sha256', 'message'));
    observe('derive', () => crypto.pbkdf2Sync('', '', 1, 16, 'sha256'));
    observe('compress', () => zlib.gzipSync('message'));
    observe('child', () => spawnSync(process.execPath, ['-e', '']));
    observe('uuid', () => {
      for (let i = 0; i < 128; i++) (i % 2 ? crypto.randomUUID() : crypto.randomUUIDv7());
    });
    observe('fresh', () => crypto.randomUUID({ disableEntropyCache: true }));
    observe('refill', () => crypto.randomUUID());
    observe('async', () => fs.stat(__filename, () => {}));
    setTimeout(() => observe('timer', stat), 1);
  });
  process.on('beforeExit', () => observe('beforeExit', fill));
  process.on('exit', () => observe('exit', stat));
  return;
}

for (const [envFlags, ...args] of [
  [''], ['', '--trace-sync-io', '--no-warnings'], ['--trace_sync_io'],
  ['--trace-sync-io', '--no-trace-sync-io'], ['', '--trace-sync-io', '--no-trace-sync-io', '--trace_sync_io'],
]) {
  const r = spawnSync(process.execPath, [...args, __filename, 'observe'], {
    encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: envFlags },
  });
  console.log(r.status, r.signal, r.stdout);
  for (const section of r.stderr.split(/^@/m).filter(Boolean)) {
    const [label, ...output] = section.split('\n');
    const [other, ...reports] = output.join('\n').split(/^\(node:\d+\) WARNING: Detected use of sync API\n/m);
    const frames = reports.map(report => [
      /\bat observe \(/.test(report), report.includes(__filename + ':'),
      /\bat (?:statSync|randomFillSync|pbkdf2Sync|spawnSync|syncBufferWrapper) \(/.exec(report)?.[0] ?? '',
      report.trim().split('\n').every(line => /^\s*at .+/.test(line)),
    ]);
    console.log(label, JSON.stringify([other, frames]));
  }
}
