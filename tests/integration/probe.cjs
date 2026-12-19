'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');

// Verify both embedding and execution. The builtin source can be present even
// when a different implementation is exported, so sample the live call stack.
const nativeSource = process.binding('natives').path;
const embedded = createHash('sha256').update(nativeSource).digest('hex');
const expected = createHash('sha256').update(readFileSync(process.argv[2])).digest('hex');
assert.equal(embedded, expected);
assert.equal(path.resolve('folder', '..', 'file'), path.join(process.cwd(), 'file'));
assert.equal(path.win32.join('//host', 'share', 'dir', 'file'), '\\\\host\\share\\dir\\file');
const cwd = process.cwd;
let frames;
try {
  process.cwd = function captureCallSite() {
    frames = new Error().stack.split('\n').filter(line => line.includes('node:path:'));
    return cwd.call(process);
  };
  assert.equal(path.resolve('a', 'b'), path.join(cwd(), 'a', 'b'));
} finally {
  process.cwd = cwd;
}
const moonbitCalled = frames.some(frame => frame.includes('4node4path7resolve'));
assert.ok(frames.length > 0);
assert.equal(moonbitCalled, process.argv[3] === 'replacement');
const main = async () => {
  const esm = await import('node:path');
  assert.strictEqual(esm.default, path);
  assert.equal(esm.posix.basename('/tmp/application.js', '.js'), 'application');
  console.log(JSON.stringify({ node: process.version, v8: process.versions.v8,
    embedded, moonbitCalled, frames }));
};
main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
