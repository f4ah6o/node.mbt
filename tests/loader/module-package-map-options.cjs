'use strict';
const { spawnSync } = require('node:child_process');
const flag = '--experimental-package-map';
const code = `
  const options = require('internal/options');
  console.log(JSON.stringify([process.execArgv.slice(0, -2), options.getOptionValue('--experimental-package-map'),
    process.allowedNodeEnvironmentFlags.has('--experimental-package-map'),
    process.allowedNodeEnvironmentFlags.has('--no-experimental-package-map')]));
`;
// Invalid content and missing paths are intentionally never opened here.
for (const flags of [
  [], [flag], [flag + '='], [flag, 'first'], ['--experimental_package_map=second'],
  [flag + '=first', flag, 'second'], ['--no-experimental-package-map'], [flag + '=-dash'],
]) {
  for (const fromEnv of [false, true]) {
    const env = fromEnv ? { NODE_OPTIONS: flags.join(' ') } : {};
    const args = [...(fromEnv ? [] : flags), '--expose-internals', '-e', code];
    const r = spawnSync(process.execPath, args, { encoding: 'utf8', env });
    console.log(JSON.stringify([flags, fromEnv, r.status, r.signal, r.stdout,
                                r.stderr.replaceAll(process.execPath, '<exe>')]));
  }
}
