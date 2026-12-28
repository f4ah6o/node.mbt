'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

async function main() {
  if (process.argv[2] !== 'child') {
    assert.throws(() => require('internal/test/binding'), { code: 'MODULE_NOT_FOUND' });
    const result = spawnSync(process.execPath,
      ['--expose-internals', '--no-warnings', __filename, 'child'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    process.stdout.write(result.stdout);
    return;
  }
  const { internalBinding } = require('internal/test/binding');
  const { getRecursiveDirents } = require('internal/fs/utils');
  const binding = internalBinding('fs');
  fs.mkdirSync('tree/sub', { recursive: true });
  fs.mkdirSync('tree/empty');
  fs.writeFileSync('tree/sub/item', 'data');
  fs.symlinkSync('sub', 'tree/link');
  function check(parts) {
    const [names, types, counts, dirs] = parts;
    assert.deepEqual(names, ['empty', 'link', 'sub', 'item', 'item']);
    assert.deepEqual(dirs, ['', 'empty', 'link', 'sub']);
    assert.ok(types instanceof Uint8Array);
    assert.ok(counts instanceof Uint32Array);
    assert.equal(types.buffer, counts.buffer);
    assert.equal(counts.byteOffset, 8);
    assert.deepEqual(Array.from(counts), [3, 0, 1, 1]);
    const values = getRecursiveDirents('tree', parts);
    assert.equal(values, names);
    assert.equal(values[1].isSymbolicLink(), true);
    assert.deepEqual(values.map(d => d.parentPath), ['tree', 'tree', 'tree', 'tree/link', 'tree/sub']);
    console.log(JSON.stringify([Array.from(types), Array.from(counts), dirs]));
  }
  check(binding.readdirRecursive('tree', 'utf8', true));
  const packed = binding.readdirRecursive('tree', 'utf8', true);
  Object.defineProperty(packed, Symbol.iterator, {
    get() { throw new Error('directory entries are addressed by index'); },
  });
  assert.equal(getRecursiveDirents('tree', packed)[1].isSymbolicLink(), true);
  const indexed = { ...binding.readdirRecursive('tree', 'utf8', true) };
  assert.equal(getRecursiveDirents('tree', indexed)[4].parentPath, 'tree/sub');
  check(await binding.readdirRecursive('tree', 'utf8', true, binding.kUsePromises));
  const request = new binding.FSReqCallback();
  check(await new Promise((resolve, reject) => {
    request.oncomplete = function(error, value) {
      assert.equal(this, request);
      if (error) reject(error);
      else resolve(value);
    };
    binding.readdirRecursive('tree', 'utf8', true, request);
  }));
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
