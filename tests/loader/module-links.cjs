'use strict';
// Model two projects linked to a workspace. Each sees a different peer,
// and the entry file itself is linked independently of the dependency.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Worker } = require('node:worker_threads');

function put(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}
for (const name of ['store', 'front', 'widget']) {
  put(name + '/package.json', JSON.stringify({ name }));
  if (name !== 'widget') put(name + '/node_modules/peer/index.js', 'module.exports = ' + JSON.stringify(name));
}
for (const name of ['store', 'front']) {
  fs.symlinkSync('../../widget', name + '/node_modules/widget', 'dir');
  fs.symlinkSync('../../widget', name + '/node_modules/alias', 'dir');
}
// Place the physical peer above the workspace so only a realpath lookup
// can reach it. Neither project should fall back to a global package.
put('node_modules/peer/index.js', "module.exports = 'widget';");
put('widget/package.json', JSON.stringify({
  name: 'widget', exports: { import: './value.mjs', require: './value.cjs' },
}));
put('widget/value.cjs', "module.exports = { name: require('peer'), file: __filename };");
put('widget/value.mjs', "import name from 'peer'; export default { name, file: import.meta.filename };");
put('store/main.cjs', `
  const { parentPort } = require('node:worker_threads');
  const { findPackageJSON } = require('node:module');
  const item = require('widget');
  const result = [__filename, process.argv[1], require.main === module, require.resolve('widget'),
    item.name, item.file, require('alias') === item, require('widget') === item,
    findPackageJSON('./node_modules/widget/value.cjs', __filename)];
  if (parentPort) parentPort.postMessage(result);
  else console.log(JSON.stringify(result));
`);
put('store/main.mjs', `
  import item from 'widget';
  import alias from 'alias';
  import { findPackageJSON } from 'node:module';
  const uri = import.meta.resolve('./node_modules/widget/value.mjs?hello#world');
  const extra = await import(uri);
  console.log(JSON.stringify([import.meta.filename, process.argv[1], import.meta.main,
    import.meta.resolve('widget'), item.name, item.file, item === alias,
    (await import('widget')).default === item, extra.default === item, uri,
    findPackageJSON('./node_modules/widget/value.mjs', import.meta.url)]));
`);
put('trace.mjs', 'export function resolve(key, ctx, next) { return next(key, ctx); }');
put('sync.mjs', `
  import { registerHooks } from 'node:module';
  registerHooks({resolve(key, ctx, next) { return next(key, ctx); }});
`);
for (const ext of ['cjs', 'mjs'])
  fs.symlinkSync('../store/main.' + ext, 'front/start.' + ext);

const dep = '--preserve-symlinks';
const main = '--preserve-symlinks-main';
const environment = { NODE_PRESERVE_SYMLINKS: '1', NODE_PRESERVE_SYMLINKS_MAIN: '1' };
function child(ext, flags, env = {}) {
  const file = 'front/start.' + ext;
  const result = spawnSync(process.execPath, [...flags, file], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  console.log(ext, flags.join(' '), result.status, result.signal);
  if (result.error) throw result.error;
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.status !== 0) process.exitCode = 1;
}
if (process.argv[2] === 'workers') {
  (async () => {
    for (const [execArgv, env] of [
      [[], {}], [[dep], {}], [[main], {}], [[dep, main], {}],
      [[], environment], [[], { NODE_OPTIONS: dep }], [['--no-preserve-symlinks'], environment],
    ]) {
      await new Promise((resolve, reject) => {
        const worker = new Worker('./front/start.cjs', { execArgv, env: { ...process.env, ...env } });
        worker.once('message', msg => console.log(JSON.stringify(msg)));
        worker.once('error', reject);
        worker.once('exit', code => { console.log('exit', code); resolve(); });
      });
    }
  })().catch(err => { console.error(err); process.exitCode = 1; });
} else if (process.argv[2] === 'hooks') {
  for (const load of [['--import', './sync.mjs'], ['--no-warnings', '--loader', './trace.mjs']]) {
    for (const flags of [[], [main], [dep], [dep, main]]) child('mjs', [...load, ...flags]);
  }
} else {
  const ext = process.argv[2];
  for (const flags of [[], [dep], [main], [main, dep]]) child(ext, flags);
  child(ext, [], environment);
  child(ext, ['--no-preserve-symlinks-main'], environment);
  child(ext, [main], { NODE_OPTIONS: '--no-preserve-symlinks', ...environment });
  child(ext, ['--no-preserve-symlinks'], { NODE_OPTIONS: dep + ' ' + main });
  child(ext, ['--preserve_symlinks'], { NODE_PRESERVE_SYMLINKS_MAIN: 'true' });
}
