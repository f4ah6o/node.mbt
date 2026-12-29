// Flags: --experimental-vfs
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');
const promises = require('node:fs/promises');
// Capture public functions before there are any mounted layers.
const { readFileSync, writeFileSync, readFile, openSync, statSync } = fs;
const { readFile: readAsync, open } = promises;
const { create, vfsBase } = require('node:vfs');

function readCallback(file) {
  return new Promise((resolve, reject) => {
    readFile(file, 'utf8', (error, result) => error ? reject(error) : resolve(result));
  });
}

async function main() {
  const first = create({ emitExperimentalWarning: false });
  const second = create({ emitExperimentalWarning: false });
  const sentinel = path.resolve('sentinel');
  writeFileSync(sentinel, 'host');
  first.mkdirSync('/data');
  first.writeFileSync('/data/item', 'first');
  second.writeFileSync('/item', 'second');
  first.symlinkSync('data/item', '/inside');
  first.symlinkSync(sentinel, '/absolute');
  first.symlinkSync('../../../../../' + sentinel.slice(1), '/parent');

  const root = vfsBase();
  assert.equal(fs.existsSync(root), false);
  const a = first.mount();
  const b = second.mount();
  const file = a + '/data/item';
  assert.throws(() => first.mount(), { code: 'ERR_INVALID_STATE' });
  assert.deepEqual(fs.readdirSync(root), [path.basename(a), path.basename(b)]);
  const tree = fs.readdirSync(root, { recursive: true, withFileTypes: true });
  assert(tree.some(d => d.isFile() && d.parentPath === a + '/data' && d.name === 'item'));
  for (const input of [file, Buffer.from(file), pathToFileURL(file), a + '/inside', a + '/data/./../data/item']) {
    assert.equal(readFileSync(input, 'utf8'), 'first');
    assert.equal(await readCallback(input), 'first');
    assert.equal(await readAsync(input, 'utf8'), 'first');
  }
  assert.equal(fs.realpathSync(a + '/inside'), file);
  assert.equal(fs.realpathSync.native(a + '/inside'), file);
  assert.equal(await readAsync(b + '/item', 'utf8'), 'second');
  assert.equal(await readAsync(sentinel, 'utf8'), 'host');

  // The raw parent traversal would point at our real sentinel if a failed
  // lookup were normalized and retried as an ordinary host path.
  const escape = a + '/..'.repeat(a.split('/').filter(Boolean).length) + sentinel;
  for (const input of [escape, Buffer.from(escape), escape.replaceAll('/', '//')]) {
    assert.equal(fs.existsSync(input), false);
    assert.throws(() => readFileSync(input), { code: 'ENOTDIR' });
    assert.throws(() => writeFileSync(input, 'bad'), { code: 'ENOTDIR' });
    await assert.rejects(readCallback(input), { code: 'ENOTDIR' });
    await assert.rejects(readAsync(input), { code: 'ENOTDIR' });
  }
  for (const input of [a + '/absolute', a + '/parent', root + '/0' + path.basename(a) + '/data/item']) {
    assert.throws(() => readFileSync(input), { code: 'ENOENT' });
    await assert.rejects(readAsync(input), { code: 'ENOENT' });
  }
  for (const op of ['copyFileSync', 'linkSync', 'renameSync']) {
    assert.throws(() => fs[op](file, b + '/item'), { code: 'EXDEV' });
    assert.throws(() => fs[op](file, sentinel), { code: 'EXDEV' });
    assert.throws(() => fs[op](sentinel, file), { code: 'ENOTDIR' });
  }
  assert.equal(readFileSync(sentinel, 'utf8'), 'host');
  assert.equal(readFileSync(b + '/item', 'utf8'), 'second');
  assert.throws(() => fs.watch(a + '/missing'), { code: 'ENOENT' });
  assert.throws(() => fs.readdirSync(a, 'invalid'), { code: 'ERR_INVALID_ARG_VALUE' });
  assert.throws(() => fs.open(file, 'invalid', () => {}), { code: 'ERR_INVALID_ARG_VALUE' });
  fs.utimesSync(file, '123', '456');
  assert.equal(statSync(file).mtimeMs, 456000);
  const controller = new AbortController();
  controller.abort();
  const options = { signal: controller.signal };
  assert.equal(readFileSync(file, options).toString(), 'first');
  await assert.rejects(readAsync(file, options), { name: 'AbortError', code: 'ABORT_ERR' });

  const fd = openSync(file, 'r+');
  assert.equal(fs.writevSync(fd, [Buffer.from('a'), Buffer.from('bc')], 1), 3);
  const parts = [Buffer.alloc(2), Buffer.alloc(3)];
  assert.equal(fs.readvSync(fd, parts, 0), 5);
  assert.equal(Buffer.concat(parts).toString(), 'fabct');
  const handle = await open(file, 'r+');
  assert.equal(handle.getAsyncId(), handle.fd);
  await handle.writeFile('X');
  assert.equal(await handle.readFile('utf8'), 'Xabct');
  await assert.rejects(readAsync(handle), { code: 'EBADF', syscall: 'fstat' });

  const order = [];
  await new Promise((resolve, reject) => {
    setImmediate(() => {
      const buffer = Buffer.alloc(2);
      process.nextTick(() => order.push('tick'));
      fs.read(fd, buffer, 0, 2, 1, (error, count, view) => {
        if (error) return reject(error);
        order.push('read', count, view === buffer, view.toString());
      });
      fs.statfs(a, error => error ? reject(error) : order.push('statfs'));
      queueMicrotask(() => order.push('microtask'));
      order.push('return');
      setImmediate(resolve);
    });
  });
  assert.deepEqual(order, ['return', 'tick', 'statfs', 'microtask', 'read', 2, true, 'ab']);
  console.log(order.join(','));

  first.unmount();
  assert.throws(() => readFileSync(file), { code: 'ENOENT' });
  assert.equal(fs.fstatSync(fd).size, 5);
  second.unmount();
  assert.throws(() => readFileSync(file), { code: 'ENOTDIR' });
  assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
  assert.equal(await handle.readFile('utf8'), 'Xabct');
  assert.equal(first.mount(), a);
  assert.equal(fs.fstatSync(fd).size, 5);
  fs.closeSync(fd);
  assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
  await handle.close();
  assert.equal(handle.fd, -1);
  first.unmount();
  assert.equal(fs.existsSync(root), false);
  console.log('done');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
