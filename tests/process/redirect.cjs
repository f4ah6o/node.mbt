'use strict';
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const source = `
  const { getOptionValue: get } = require('internal/options');
  console.log('state', process.listeners('warning').map(f => f.name).join(','),
    process.noWarnings, process.throwDeprecation, process.noDeprecation,
    get('--warnings'), get('--throw-deprecation'), get('--pending-deprecation'));
  process.on('warning', w => console.log('event', w.name, w.code));
  process.on('uncaughtException', e => console.log('raised', e.name, e.code));
  process.emitWarning('old', { type: 'DeprecationWarning', code: 'TEST1' });
  process.emitWarning('message', { code: 'TEST2', detail: 'more' });
  process.emitWarning('another');
  process.nextTick(() => console.log('tick'));
`;
const output = 'file.log';
const alternate = 'extra.log';
const clean = text => text.replace(/\(node:\d+\)/g, '(node:PID)');
// Keep redirect-file byte-order assertions deterministic: Node schedules
// separate asynchronous appendFile operations on the libuv threadpool.
const cases = [
  [[], {}], [['--no-warnings'], {}], [['--no-deprecation'], {}],
  [['--throw-deprecation'], {}],
  [['--no-throw-deprecation'], { NODE_OPTIONS: '--throw-deprecation' }],
  [['--disable-warning=TEST1'], { NODE_REDIRECT_WARNINGS: output, UV_THREADPOOL_SIZE: '1' }],
  [['--redirect-warnings', alternate], { NODE_REDIRECT_WARNINGS: output, UV_THREADPOOL_SIZE: '1' }],
  [[], { NODE_OPTIONS: '--redirect-warnings=' + output + ' --disable-warning=Warning', UV_THREADPOOL_SIZE: '1' }],
  [['--redirect-warnings=missing/fail'], {}],
];
for (const [args, env] of cases) {
  const child = spawnSync(process.execPath, ['--expose-internals', ...args, '-e', source],
    { env: { PATH: '/nonexistent', LANG: 'C.UTF-8', TZ: 'UTC', ...env }, encoding: 'utf8' });
  assert.ifError(child.error);
  assert.equal(child.status, 0);
  const effects = [];
  for (const file of [output, alternate]) {
    if (!fs.existsSync(file)) continue;
    effects.push([file, clean(fs.readFileSync(file, 'utf8'))]);
    fs.unlinkSync(file);
  }
  console.log(JSON.stringify([child.stdout, clean(child.stderr), effects]));
}
