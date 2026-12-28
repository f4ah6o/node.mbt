'use strict';
const { spawnSync } = require('node:child_process');
const code = [
  'function depth(n) { try { return depth(n + 1); } catch (e) { return [n, e.name]; } }',
  'console.log(JSON.stringify([process.execArgv[0], ...depth(0)]))'
].join('\n');
const probe = flag => {
  const r = spawnSync(process.execPath, [flag, '-e', code], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
};
const small = probe('--stack-size=256');
const large = probe('--stack_size=768');
// Compare the direction of the change. Exact call depths depend on the VM.
console.log(small[0], large[0], small[2], large[2], small[1] > 0, large[1] > small[1]);
