'use strict';
const { spawnSync } = require('node:child_process');
const code = `
  const flag = '--experimental-import-text';
  const options = require('internal/options');
  const flags = process.allowedNodeEnvironmentFlags;
  console.log(JSON.stringify([options.getOptionValue(flag), flags.has(flag), flags.has('--no-experimental-import-text')]));
  import('data:text/plain,hello', {with:{type:'text'}})
    .then(m => console.log(m.default), e => console.log(e.name, e.code));
`;
const on = '--experimental-import-text';
const off = '--no-experimental-import-text';
for (const [flags, defaults] of [
  [[], ''], [[on], ''], [[off], on], [[], on], [[on], off], [[on, off], ''],
  [['--experimental_import_text'], ''], [[on + '=true'], ''], [[], off],
]) {
  const result = spawnSync(process.execPath, ['--no-warnings', '--expose-internals', ...flags, '-e', code],
    { env: { NODE_OPTIONS: defaults }, encoding: 'utf8' });
  console.log(JSON.stringify([flags, defaults, result.status, result.signal, result.stdout,
                              result.stderr.replaceAll(process.execPath, '<exe>')]));
}
