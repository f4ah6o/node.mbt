'use strict';
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
fs.writeFileSync('hooks.mjs', `
import { writeSync, readFileSync } from 'node:fs';
const log = (...v) => writeSync(1,JSON.stringify(v)+'\\n');
export async function resolve(id, ctx, next) {
  log('resolve', id, ctx.parentURL, ctx.importAttributes);
  return next(id);
}
export async function load(url, ctx, next) {
  const res = await next(url, ctx);
  log('load', url, ctx.format, res.format, typeof res.source);
  if (process.env.INJECT && res.format === 'commonjs') res.source = readFileSync(new URL(url));
  return res;
}
`);
fs.writeFileSync('child.cjs', 'module.exports = { child: true };');
fs.writeFileSync('value.json', '{"num":12}');
fs.writeFileSync('entry.cjs', `
const log = (...v) => console.log(JSON.stringify(v));
log('shape', Object.keys(require), Object.keys(require.resolve), require.main === module, module.id);
for (const id of ['os','node:os','./child.cjs','./value.json','./missing.js']) {
  try { log('path', id, require.resolve(id)); } catch(e) { log('path', id, e.code) }
  try {
    const v = require(id);
    log('value', id, typeof v.platform, v.child, v.num, require(id) === v);
  } catch(e) { log('value', id, e.code, e.name) }
}
`);
for (const inject of ['', '1']) {
  const r = spawnSync(process.execPath, ['--no-warnings', '--loader', './hooks.mjs', 'entry.cjs'], {
    encoding: 'utf8', env: { PATH: '/nonexistent', TZ: 'UTC', LANG: 'C.UTF-8', INJECT: inject }, timeout: 5000,
  });
  const clean = s => s.replaceAll(process.cwd(), '<cwd>').trim();
  console.log(inject, r.status, r.signal, clean(r.stdout), clean(r.stderr));
}
