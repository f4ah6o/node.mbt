'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const installed = require('node:module').createRequire(path.resolve(process.argv[2], '..', 'package.json'));
const { glob, globSync } = installed('tinyglobby');
const findUp = installed('find-up');
const read = installed('read-cache');

async function main() {
  const root = path.resolve('project');
  const src = path.join(root, 'src');
  for (const name of ['a.js', 'b.ts', 'deep/c.ts', 'nested/ignored.ts', 'deep/LICENSE', '.dot.js']) {
    const file = path.join(src, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, name);
  }
  const options = { cwd: src, ignore: ['nested/**'], onlyFiles: true };
  const patterns = ['**/*.{js,ts}'];
  const files = (await glob(patterns, options)).sort();
  assert.deepEqual(files, ['a.js', 'b.ts', 'deep/c.ts']);
  assert.deepEqual(globSync(patterns, options).sort(), files);
  const config = path.join(root, 'tool.json');
  fs.writeFileSync(config, '{"step":1}');
  fs.utimesSync(config, 100000, 100000);
  const cwd = path.join(src, 'deep');
  const choose = directory => {
    if (directory === root) return 'tool.json';
    return directory.startsWith(root + path.sep) ? false : findUp.stop;
  };
  // The matcher stops at the synthetic project and never searches its parent.
  const found = await findUp(choose, { cwd });
  assert.equal(found, config);
  assert.equal(findUp.sync(choose, { cwd }), config);
  assert.equal((await read(found, 'utf8')), '{"step":1}');
  assert.equal(read.sync(config, 'utf8'), '{"step":1}');
  fs.writeFileSync(config, '{"step":2}');
  fs.utimesSync(config, 100002, 100002);
  assert.equal((await read(config)).toString(), '{"step":2}');
  assert.equal(read.get(config, 'utf8'), '{"step":2}');
  fs.unlinkSync(config);
  await assert.rejects(read(config), { code: 'ENOENT' });
  assert.equal(read.get(config), null);
  read.clear();
  console.log(JSON.stringify([files, path.relative(root, found)]));
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
