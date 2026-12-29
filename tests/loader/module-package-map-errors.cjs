'use strict';
const { writeFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const sources = [
  undefined, '{', null, 1, '"x"', [], {},
  { packages: null }, { packages: [] }, { packages: {} },
  { packages: { owner: null } }, { packages: { owner: 1 } },
  { packages: { owner: { url: ".", dependencies: 5 } } },
  { packages: { owner: { url: ".", dependencies: { pkg: 1 } } } },
  { packages: { owner: {} } },
  { packages: { owner: { url: false } } },
  { packages: { owner: { url: 'https://example.invalid/pkg/' } } },
  { packages: { owner: { url: 'file:///a%2fb' } } },
  { packages: { a: { url: './' }, b: { url: './x/..' } } },
  { packages: { owner: { url: '.', dependencies: { pkg: 'unknown' } } } },
  { packages: { other: { url: './outside' } } },
];
for (const [i, source] of sources.entries()) {
  if (source !== undefined) writeFileSync('map.json', typeof source === 'string' ? source : JSON.stringify(source));
  const code = `
    const log = x => console.log(JSON.stringify(x).replaceAll(process.cwd(), '<root>'));
    process.on('warning', w => log([w.name, w.message]));
    for (const id of ['pkg', 'pkg/entry']) {
      try { log(require.resolve(id)); }
      catch (e) { log([e.name, e.code, e.message, Object.keys(e), e.cause?.name, e.cause?.code]); }
    }
  `;
  const r = spawnSync(process.execPath, ['--no-warnings', '--experimental-package-map=map.json', '-e', code],
                      { encoding: 'utf8', env: {} });
  console.log(JSON.stringify([i, r.status, r.signal, r.stdout, r.stderr]));
}
