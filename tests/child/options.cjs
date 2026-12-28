'use strict';
const cp = require('node:child_process');

// A local non-existent executable distinguishes synchronous option validation
// from a failed attempt to spawn. Do not request a different user or group.
const missing = './missing-child';
const values = [undefined, null, false, true, 0, 1, '', 'NO-SUCH', NaN, Infinity,
                1.5, -1.25, [], {}, function unsupported() {}];
function record(group, index, fn) {
  let got;
  try {
    const result = fn();
    got = [result?.error?.code, result?.status, result?.signal, !result?.output];
  } catch (error) {
    got = [error.name, error.code, error.message];
  }
  console.log(JSON.stringify([group, index, got]));
}
for (const key of ['cwd', 'detached', 'uid', 'gid', 'shell', 'argv0', 'windowsHide',
                   'windowsVerbatimArguments', 'killSignal', 'timeout', 'maxBuffer',
                   'serialization', 'stdio', 'encoding']) {
  for (const [index, value] of values.entries()) {
    if ((key === 'uid' || key === 'gid') && Number.isInteger(value)) continue;
    if (key === 'shell' && (value === true || (typeof value === 'string' && value))) continue;
    record(key, index, () => cp.spawnSync(missing, [], { [key]: value }));
  }
}
for (const key of ['options', 'args', 'file', 'options.raw', 'envPairs', 'rawArgs']) {
  for (const [index, value] of values.entries()) {
    if (key === 'options.raw' && typeof value === 'object' && value !== null && !Array.isArray(value))
      continue;
    if ((key === 'envPairs' || key === 'rawArgs') && (value === undefined || Array.isArray(value)))
      continue;
    if (key === 'file' && typeof value === 'string' && value) continue;
    record(key, index, () => {
      if (key === 'file') return cp.spawnSync(value, []);
      if (key === 'args') return cp.spawnSync(missing, value);
      if (key === 'options') return cp.spawnSync(missing, [], value);
      const child = new cp.ChildProcess();
      if (key === 'options.raw') return child.spawn(value);
      if (key === 'envPairs') {
        return child.spawn({ envPairs: value, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      }
      return child.spawn({ file: missing, args: value });
    });
  }
}
const nul = 'a\0b';
record('nul', 'file', () => cp.spawnSync(nul));
record('nul', 'args', () => cp.spawnSync(missing, [nul]));
record('nul', 'argv0', () => cp.spawnSync(missing, [], { argv0: nul }));
record('nul', 'cwd', () => cp.spawnSync(missing, [], { cwd: nul }));
record('nul', 'env.key', () => cp.spawnSync(missing, [], { env: { [nul]: 'x' } }));
record('nul', 'env.value', () => cp.spawnSync(missing, [], { env: { a: nul } }));
