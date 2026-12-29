'use strict';
const { writeFileSync: write, mkdirSync, symlinkSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

for (const dir of ['app/lib', 'app/node_modules/undeclared', 'lib #1', 'alt', 'link'])
  mkdirSync(dir, { recursive: true });
write('app/package.json', JSON.stringify({
  name: 'app', type: 'module', imports: { '#local': './local.cjs', '#via': '@s/name' },
}));
write('app/local.cjs', 'module.exports = 42;');
write('app/node_modules/undeclared/index.js', 'module.exports="unexpected fallback"');
write('lib #1/package.json', JSON.stringify({ exports: {
  '.': { import: './entry.mjs', require: './entry.cjs' },
  './custom': { local: './alt.cjs', default: './entry.cjs' },
}}));
write('lib #1/entry.cjs', 'module.exports = "require";');
write('lib #1/entry.mjs', 'export default "import";');
write('lib #1/alt.cjs', 'module.exports = "custom";');
write('alt/index.js', 'module.exports = "nested";');
const packages = {
  root: { url: 'app', dependencies: { '@s/name': 'lib-v1' } },
  nested: { url: 'app/lib', dependencies: { '@s/name': 'lib-v2' } },
  'lib-v1': { url: 'lib%20%231/' },
  'lib-v2': { url: pathToFileURL('alt').href },
};
write('aliases.json', JSON.stringify({ packages }));
symlinkSync('../aliases.json', 'link/config.json');
write('app/run.mjs', `
  import { pathToFileURL } from 'node:url';
  import { createRequire } from 'node:module';
  import { writeFileSync } from 'node:fs';
  import entry from '@s/name';
  const req = createRequire(import.meta.url);
  const child = createRequire(new URL('./lib/main.cjs', import.meta.url));
  const root = process.cwd();
  console.log(entry, req('@s/name'), req('@s/name/custom'), child('@s/name'));
  console.log(req('#local'), req('#via'), (await import('#via')).default);
  console.log(req.resolve('@s/name', { paths: [root + '/app/lib'] }).replace(root, '<root>'));
  console.log(import.meta.resolve('@s/name').replace(pathToFileURL(root).href, '<root>'));
  // The map is parsed once. A later resolution from a different importer
  // must still use the same dependency table.
  writeFileSync('aliases.json', '{}');
  console.log(createRequire(root + '/app/sibling.js')('@s/name/custom'));
  for (const id of ['undeclared', 'undeclared/foo', '@s/name/private']) {
    for (const op of [() => req.resolve(id), () => import.meta.resolve(id)]) {
      try { console.log(op()); }
      catch (e) {
        console.log(JSON.stringify([e.name, e.code, e.message, e.requireStack]).replaceAll(root, '<root>'));
      }
    }
  }
`);
const r = spawnSync(process.execPath, [
  '--no-warnings', '--conditions=local', '--experimental-package-map', 'link/config.json', 'app/run.mjs',
], { encoding: 'utf8', env: {} });
console.log(r.status, r.signal, r.stdout, r.stderr);
