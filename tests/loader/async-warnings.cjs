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
