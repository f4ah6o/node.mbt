'use strict';
const { spawnSync } = require('node:child_process');
const { symlinkSync, writeFileSync } = require('node:fs');
const { pathToFileURL } = require('node:url');

const code = `
  console.log(JSON.stringify([
    process.argv.slice(1), process.execArgv, import.meta.main, import.meta.url,
    import.meta.filename, Reflect.ownKeys(import.meta),
  ]));
`;
writeFileSync('a b.mjs', code);
symlinkSync('a b.mjs', 'alias.mjs');
writeFileSync('main-entry.cjs', `
  console.log(JSON.stringify([
    process.argv.slice(1), process.execArgv, require.main === module,
    __filename, module.id, module.parent?.id,
  ]));
`);
writeFileSync('observe.cjs', `
  process.on('warning', w => console.log('warning', w.name, w.message));
  console.log('preload', process.argv.slice(1));
`);
writeFileSync('observe-hooks.cjs', `
  require('node:module').registerHooks({
    resolve(key, context, next) {
      console.log('resolve', key, context.parentURL);
      return next(key, context);
    },
    load(url, context, next) {
      console.log('load', url, context.format);
      return next(url, context);
    },
  });
`);
for (const args of [
  ['a%20b.mjs?mode=one#v2', 'arg'],
  [pathToFileURL('a b.mjs').href + '#hash', '--flag'],
  ['--no-entry-url', 'a b.mjs'],
  ['alias.mjs'],
  ['--preserve-symlinks-main', 'alias.mjs'],
  ['main-entry.cjs?query'],
  ['node:path'],
  ['data:text/javascript,' + encodeURIComponent(code)],
  ['-r', './observe.cjs', 'alias.mjs'],
  ['--import', './observe.cjs', 'alias.mjs'],
  ['-r', './observe-hooks.cjs', 'alias.mjs'],
  ['--check', 'alias.mjs'],
  ['-p', '2 + 2'],
]) {
  const result = spawnSync(process.execPath, ['--entry-url', ...args], { encoding: 'utf8', env: {} });
  console.log(JSON.stringify([args, result.status, result.signal, result.stdout,
                              result.stderr.replace(/\(node:\d+\)/g, '(node:PID)')]));
}
