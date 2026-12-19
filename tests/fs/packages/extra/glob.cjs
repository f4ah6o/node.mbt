'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const installed = createRequire(path.resolve(process.argv[2], '..', 'package.json'));
const { glob, globSync, globIterate } = installed('glob');
const { PathScurry } = installed('path-scurry');
async function main() {
  const { readdirpPromise } = await import(pathToFileURL(installed.resolve('readdirp')).href);
  const root = 'tree';
  for (const name of ['a/first.js', 'a/nested/second.ts', '.dot/hidden.js', 'b/case.JS', 'b/data.txt']) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, name);
  }
  const opts = { cwd: root, dot: true, nocase: true, ignore: ['**/nested/**'] };
  const pattern = '**/*.{js,ts}';
  const sync = globSync(pattern, opts).sort();
  assert.deepEqual(await glob(pattern, opts).then(values => values.sort()), sync);
  const streamed = [];
  for await (const name of globIterate(pattern, opts)) streamed.push(name);
  assert.deepEqual(streamed.sort(), sync);
  console.log('glob', sync.join('|'));
  const names = files => files.map(name => path.relative(root, name) || '.').sort();
  const tree = names(await new PathScurry(root).walk({ withFileTypes: false }));
  assert.deepEqual(names(new PathScurry(root).walkSync({ withFileTypes: false })), tree);
  console.log('walk', tree.join('|'));
  const entries = await readdirpPromise(root, { type: 'files', alwaysStat: true });
  assert.equal(entries.length, 5);
  console.log('files', entries.map(e => e.path + '=' + e.stats.size).sort().join('|'));
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
