'use strict';
const { spawnSync } = require('node:child_process');
const trace = '--trace-require-module';
const tla = '--experimental-print-required-tla';
const code = `
  const { getOptionValue } = require('internal/options');
  console.log(JSON.stringify(process.execArgv.slice(0, -2)),
              getOptionValue('--trace-require-module'), getOptionValue('--experimental-print-required-tla'));
`;
function run(args, defaults) {
  const env = defaults.length ? { NODE_OPTIONS: defaults.join(' ') } : {};
  const argv = [...args, '--expose-internals', '-e', code];
  const r = spawnSync(process.execPath, argv, { encoding:'utf8', env });
  console.log(JSON.stringify([args, defaults, r.status, r.signal, r.stdout,
                              r.stderr.replaceAll(process.execPath, '<exe>')]));
}
for (const flags of [
  [trace], [trace, 'all'], [trace + '='], [trace + '=ALL'], [trace + '=1'],
  ['--trace_require_module=no-node-modules'], [trace + '=all', trace + '=bad'],
  [trace + '=bad', trace + '=all'], [trace + '=all', trace + '=no-node-modules'],
  [tla + '=1'], [tla + '=false'], [tla, '--no-experimental-print-required-tla'],
  ['--experimental_print_required_tla'], ['--no-trace-require-module'],
]) {
  run(flags, []);
  run([], flags);
}
run([trace + '=all'], [trace + '=bad']);
run([trace + '=no-node-modules'], [trace + '=all']);
