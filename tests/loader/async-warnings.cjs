'use strict';
const { spawnSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
writeFileSync('one.mjs', 'export async function initialize() {}');
writeFileSync('two.mjs', 'export async function load(url, ctx, next) { return next(url); }');
writeFileSync('empty.cjs', '');
writeFileSync('register.cjs', `
  const { register } = require('node:module');
  const base = require('node:url').pathToFileURL(__filename);
  process.on('warning', w => console.log(JSON.stringify([w.name, w.code, w.message])));
  register('./one.mjs', base);
  register('./two.mjs', {parentURL: base});
`);
for (const args of [
  ['register.cjs'], ['--no-warnings', 'register.cjs'], ['--no-deprecation', 'register.cjs'],
  ['--disable-warning=DEP0205', 'register.cjs'],
  ['--loader', './one.mjs', 'empty.cjs'],
  ['--experimental-loader', './one.mjs', '--loader=./two.mjs', 'empty.cjs'],
  ['--disable-warning=ExperimentalWarning', '--loader=./one.mjs', 'empty.cjs'],
]) {
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 4500 });
  const clean = s => s.replace(/\(node:\d+\)/g,'(node:PID)').replaceAll(process.execPath, '<exe>');
  console.log(JSON.stringify([args, r.status, r.signal, r.error?.code, clean(r.stdout), clean(r.stderr)]));
}

// The upstream worker-conditions test terminates its worker as soon as
// the result arrives, which can race with delivery of the real warning.
// Keep a separate delayed control for the actual warning semantics.
writeFileSync('worker.mjs', `
  import { register } from 'node:module';
  import process from 'node:process';
  process.on('warning', w => postMessage([w.name, w.code]));
  register('./one.mjs', import.meta.url);
  await import('./two.mjs');
  setTimeout(() => postMessage('done'), 150);
`);
writeFileSync('parent.mjs', `
  import assert from 'node:assert/strict';
  const worker = new Worker(new URL('./worker.mjs', import.meta.url), {type: 'module'});
  worker.onerror = e => { throw e.error || new Error(e.message); };
  worker.onmessage = ({data}) => {
    console.log(JSON.stringify(data));
    if (data === 'done') worker.terminate();
  };
`);
const assert = require('node:assert/strict');
for (const flag of [[], ['--no-warnings'], ['--no-deprecation']]) {
  const args = ['--experimental-web-worker', ...flag, 'parent.mjs'];
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 4500 });
  const stderr = r.stderr.replace(/\(node:\d+\)/g,'(node:PID)');
  assert.equal(r.status, 0);
  assert.equal(r.signal, null);
  assert.equal(r.stdout, (flag[0] === '--no-deprecation' ? '' :
    '["DeprecationWarning","DEP0205"]\n') + '"done"\n');
  assert.equal(stderr, flag.length ? '' :
    '(node:PID) [DEP0205] DeprecationWarning: `module.register()` is deprecated. Use `module.registerHooks()` instead.\n' +
    '(Use `node --trace-deprecation ...` to show where the warning was created)\n');
  console.log(JSON.stringify([args, r.status, r.signal, r.stdout, stderr]));
}
