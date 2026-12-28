'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');

async function copy(mode, src, dest, options) {
  if (mode === 'sync') return fs.cpSync(src, dest, options);
  if (mode === 'promise') return fs.promises.cp(src, dest, options);
  return new Promise((resolve, reject) => {
    fs.cp(src, dest, options, function(error, result) {
      assert.equal(arguments.length, error ? 1 : 2);
      assert.equal(this, undefined);
      if (error) reject(error);
      else resolve(result);
    });
  });
}

async function filteredTree(mode) {
  const order = [];
  const directory = fs.opendirSync('tree');
  try {
    let entry;
    while ((entry = directory.readSync())) order.push(entry.name);
  } finally {
    directory.closeSync();
  }
  const calls = [];
  let context;
  const options = {
    recursive: true,
    marker: 'original',
    filter(src, dest) {
      context ??= this;
      assert.equal(this, context);
      assert.notEqual(this, options);
      assert.equal(this.marker, 'original');
      assert.equal(this.force, true);
      assert.equal(this.mode, 0);
      calls.push([src, dest]);
      return src === './tree/' || src === 'tree/selected';
    }
  };
  const pending = copy(mode, './tree/', './result/', options);
  assert.ok(calls.length > 0);
  options.marker = 'changed';
  await pending;
  assert.deepEqual(calls[0], ['./tree/', './result/']);
  assert.deepEqual(calls.slice(1), order.map(name => ['tree/' + name, 'result/' + name]));
  assert.deepEqual(fs.readdirSync('result'), ['selected']);
  fs.rmSync('result', { recursive: true });
}

async function main() {
  fs.mkdirSync('tree');
  const source = 'tree/selected';
  fs.writeFileSync(source, 'kept');
  for (let i = 0; i < 35; i++) fs.writeFileSync('tree/child-' + i, 'skip');
  for (const mode of ['sync', 'callback', 'promise']) {
    await filteredTree(mode);
    for (const [options, code] of [
      [{ mode: 8, filter: true }, 'ERR_OUT_OF_RANGE'],
      [{ dereference: true, verbatimSymlinks: true, filter: 0 }, 'ERR_INCOMPATIBLE_OPTION_PAIR'],
      [{ force: undefined }, 'ERR_INVALID_ARG_TYPE']
    ]) {
      await assert.rejects(copy(mode, source, 'result', options), error => {
        assert.equal(error.code, code);
        assert.ok(String(error).includes('[' + code + ']'));
        return true;
      });
    }
    await copy(mode, source, 'result', Object.create({ filter: () => false }));
    assert.equal(fs.readFileSync('result', 'utf8'), 'kept');
    fs.unlinkSync('result');
    // Only asynchronous copies assimilate a thenable filter result.
    const decision = { then(resolve) { resolve(false); } };
    await copy(mode, source, 'result', { filter: () => decision });
    assert.equal(fs.existsSync('result'), mode === 'sync');
    if (mode === 'sync') fs.unlinkSync('result');
    const bad = new Error('filter failed');
    await assert.rejects(copy(mode, 'tree', 'result', {
      recursive: true, filter(path) { if (path === 'tree') return true; throw bad; }
    }), error => error === bad);
    fs.rmSync('result', { recursive: true });
    console.log(mode, 'checked');
  }
  class Decision extends Promise {}
  assert.throws(() => fs.cpSync(source, 'result', { filter: () => Decision.resolve(false) }), {
    code: 'ERR_INVALID_RETURN_VALUE', message: /an instance of Decision/
  });
  const options = { filter: () => Promise.reject(null) };
  await assert.rejects(copy('callback', source, 'result', options), {
    code: 'ERR_FALSY_VALUE_REJECTION', reason: null
  });
  await copy('promise', source, 'result', options).then(
    () => assert.fail('expected a rejection'), reason => assert.equal(reason, null));
  await assert.rejects(fs.promises.cp(Buffer.from('tree'), 'result', { recursive: true }),
                       { code: 'ERR_INVALID_ARG_TYPE', message: /"paths\[0\]"/ });
  assert.equal(fs.existsSync('result'), false);
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
