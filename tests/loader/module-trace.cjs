'use strict';
const { mkdirSync, writeFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
mkdirSync('node_modules/pkg', { recursive:true });
writeFileSync('lib.mjs', 'export const x=4;');
writeFileSync('other.mjs', 'export const y=5;');
writeFileSync('node_modules/pkg/index.js', 'module.exports = require("../../lib.mjs");');
writeFileSync('load.cjs', 'require("./other.mjs");');
writeFileSync('experiment.cjs', `
  const observed = [];
  process.on('warning', w => {
    const owner = w.stack.split('\\n').find(l => l.includes('load.cjs:'));
    observed.push([w.name, w.code, w.message.replaceAll(process.cwd(), '<cwd>'),
                   owner?.replaceAll(process.cwd(), '<cwd>')]);
  });
  console.log('before', observed.length);
  const a = require('pkg');
  const b = require('./load.cjs');
  console.log('sync', a.x, b, observed.length);
  process.nextTick(() => console.log('tick', JSON.stringify(observed)));
`);
for (const mode of ['all', 'no-node-modules', '']) {
  const flags = mode ? ['--trace-require-module=' + mode] : [];
  const r = spawnSync(process.execPath, ['--no-warnings', ...flags, 'experiment.cjs'], {encoding:'utf8'});
  console.log(mode, r.status, r.stdout.trim(), r.stderr);
}
for (const flag of ['', '--no-extra-info-on-fatal-exception', '--extra-info-on-fatal-exception']) {
  const args = [...(flag ? [flag] : []), '-e', 'throw new Error("fault")'];
  const r = spawnSync(process.execPath, args, {encoding:'utf8'});
  console.log(flag, r.status, r.stdout, r.stderr.trim().endsWith('Node.js ' + process.version));
}
