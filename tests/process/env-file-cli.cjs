'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

fs.writeFileSync('first.env', 'A=first\nB=one\nKEEP=wrong\nEMPTY=wrong\n');
fs.writeFileSync('second.env', 'A=last\nNODE_OPTIONS=--no-warnings\n');
fs.writeFileSync('trace.env', 'NODE_OPTIONS=--trace-warnings\n');
fs.writeFileSync('invalid.env', 'NODE_OPTIONS=--eval=42\n');
fs.writeFileSync('preload.cjs', 'process.env.FROM_PRELOAD = process.env.A;\n');
fs.mkdirSync('dir');
const source = `
  const e = process.env;
  console.log(JSON.stringify([e.A, e.B, e.KEEP, e.EMPTY, e.NODE_OPTIONS, e.FROM_PRELOAD,
    process.listenerCount('warning'), process.traceProcessWarnings,
    process.execArgv.slice(0, -2)]));
`;
function check(args, expected, extra = {}, evaluate = true) {
  const child = spawnSync(process.execPath, evaluate ? [...args, '-e', source] : args,
    { encoding: 'utf8', env: {
      LANG: 'C.UTF-8', TZ: 'UTC', PATH: '/nonexistent', KEEP: 'parent', EMPTY: '', ...extra,
    } });
  assert.ifError(child.error);
  assert.equal(child.status, expected);
  assert.equal(child.signal, null);
  if (expected === 0) {
    const state = JSON.parse(child.stdout);
    assert.equal(state[2], 'parent');
    assert.equal(state[3], '');
  } else {
    assert.equal(child.stdout, '');
    assert.ok(child.stderr);
  }
  console.log(JSON.stringify([args, child.status, child.stdout,
    child.stderr.replaceAll(process.execPath, '<exe>')]));
}
check(['--env-file=first.env', '--env-file', 'second.env'], 0);
check(['--env-file=second.env', '--env-file=first.env'], 0);
check(['--env-file-if-exists=absent', '--env-file=first.env'], 0);
check(['--env-file=second.env', '--warnings'], 0);
check(['--env-file=second.env'], 0, { NODE_OPTIONS: '--trace-warnings' });
check(['--env-file=trace.env', '--no-trace-warnings'], 0);
check(['-r', './preload.cjs', '--env-file=first.env'], 0);
check(['--env-file=missing', '--env-file=also-missing'], 9);
check(['--env-file-if-exists=dir'], 9);
check(['--env-file=invalid.env'], 9);
check([], 9, { NODE_OPTIONS: '--env-file=first.env' });
check(['--env-file'], 9, {}, false);
