'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { snapshot } = require('node:test');
const { SnapshotManager, defaultResolveSnapshotPath, defaultSerializers } =
  require('internal/test_runner/snapshot');
const resolve = path => path + '.snap';
const note = { name: 'first' };
let calls = 0;
snapshot.setResolveSnapshotPath(path => { calls++; return resolve(path); });
const functions = [value => value.name, value => value.toUpperCase()];
snapshot.setDefaultSnapshotSerializers(functions);
functions.length = 0;
const writer = new SnapshotManager(true);
const reader = new SnapshotManager(false);
const name = 'nested-cache/case';
const context = { filePath: name, fullName: 'emoji 😄 / `$' + '{x}\n\r\u0000\ud800\udfff\ud800' };
const write = writer.createAssert();
const read = reader.createAssert();
write.call(context, note);
write.call(context, 5, { serializers: [v => '\\' + v + '`$' + '{x}'] });
assert.equal(calls, 1);
assert.equal(fs.existsSync(resolve(name)), false);
writer.writeSnapshotFiles();
read.call(context, note);
fs.renameSync(resolve(name), resolve(name) + '.old');
read.call(context, 5, { serializers: [v => '\\' + v + '`$' + '{x}'] });
assert.equal(calls, 2);
console.log(JSON.stringify(fs.readFileSync(resolve(name) + '.old', 'utf8')));
const fail = new Error('original');
for (const tryIt of [
  () => read.call(context, note),
  () => writer.serialize(note, [() => { throw fail; }]),
  () => reader.serializeWithoutEscape(note, [() => { throw fail; }]),
  () => reader.createFileAssert()('anything', 'no-such/file'),
  () => writer.createFileAssert()('anything', resolve(name) + '.old/file'),
]) {
  assert.throws(tryIt, e => {
    console.log(JSON.stringify([e.name, e.code, e.message, e.filename, e.snapshot,
                                e.input === note, e.cause === fail, e.cause?.code]));
    return e.code === 'ERR_INVALID_STATE';
  });
}
console.log(writer.serializeWithoutEscape(42, []), calls);
snapshot.setResolveSnapshotPath(defaultResolveSnapshotPath);
snapshot.setDefaultSnapshotSerializers(defaultSerializers);
