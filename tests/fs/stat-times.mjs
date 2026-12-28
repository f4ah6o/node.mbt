import assert from 'node:assert/strict';
import fs from 'node:fs';
import { promisify } from 'node:util';

const file = 'clock';
fs.writeFileSync(file, 'sample');
fs.symlinkSync(file, 'link');
const handle = await fs.promises.open(file, 'r+');
const big = { bigint: true };

// A profile with no Temporal support can still use the Date accessors.
// A failed read must leave the lazy property available for a later retry.
const first = fs.statSync(file);
const temporal = globalThis.Temporal;
try {
  globalThis.Temporal = undefined;
  assert.throws(() => first.mtimeInstant, { name: 'Error', code: 'ERR_NO_TEMPORAL' });
  assert.ok(first.mtime instanceof Date);
  assert.ok(!Object.hasOwn(first, 'mtimeInstant'));
} finally {
  globalThis.Temporal = temporal;
}
assert.ok(first.mtimeInstant instanceof Temporal.Instant);

function verify(stats, exact) {
  for (const key of ['atime', 'mtime', 'ctime', 'birthtime']) {
    const field = key + 'Instant';
    const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(stats), field);
    assert.ok(descriptor.enumerable && descriptor.configurable);
    assert.ok(!Object.hasOwn(stats, field));
    const instant = stats[field];
    assert.ok(instant instanceof Temporal.Instant);
    assert.equal(instant.epochNanoseconds, exact[key + 'Ns']);
    assert.equal(stats[field], instant);
    assert.ok(Object.keys(stats).includes(field));
    stats[field] = null;
    assert.equal(stats[field], null);
    delete stats[field];
    assert.equal(stats[field].epochNanoseconds, instant.epochNanoseconds);
    assert.ok(stats[key] instanceof Date);
    assert.equal(exact[key + 'Ms'], exact[key + 'Ns'] / 1000000n);
  }
  // Compare the actual timestamps set by the test. ctime and birthtime
  // depend on the wall clock, so compare them to the file's own bigint stat.
  console.log(String(stats.atimeInstant.epochNanoseconds),
              String(stats.mtimeInstant.epochNanoseconds));
}

try {
  fs.utimesSync(file, '-1.000250123', 1713037251.367555);
  verify(fs.statSync(file), fs.statSync(file, big));
  verify(fs.fstatSync(handle.fd, big), await handle.stat(big));
  await handle.utimes('0.000000567', '2.123456789');
  verify(await fs.promises.stat(file), await fs.promises.stat(file, big));
  const before = fs.statSync(file, big).mtimeNs;
  await promisify(fs.lutimes)('link', 10.000123456, new Date(-1));
  verify(await promisify(fs.lstat)('link'), fs.lstatSync('link', big));
  assert.equal(fs.statSync(file, big).mtimeNs, before);
  const atime = fs.statSync(file, big).atimeNs;
  await fs.promises.utimes('link', new Date(NaN), '  ');
  assert.equal((await handle.stat(big)).atimeNs, atime);
  verify(await promisify(fs.fstat)(handle.fd), await handle.stat(big));
  assert.equal(fs._toUnixTimestamp(''), 0);
  assert.equal(fs._toUnixTimestamp('-2.75'), -2.75);
  assert.ok(fs._toUnixTimestamp(-2.75) > 0);
  assert.throws(() => fs.utimesSync(file, {}, 1), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
} finally {
  await handle.close();
}
console.log('done');
