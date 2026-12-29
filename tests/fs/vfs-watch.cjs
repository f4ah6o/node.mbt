// Flags: --experimental-vfs
'use strict';
const assert = require('node:assert/strict');
const v = require('node:vfs').create({ emitExperimentalWarning: false });

async function main() {
  v.mkdirSync('/db/tmp', { recursive: true });
  const ac = new AbortController();
  const it = v.promises.watch('/db', {
    interval: 10, recursive: true, encoding: 'buffer', signal: ac.signal,
  });
  const first = it.next();
  v.writeFileSync('/db/tmp/key', 'a');
  const added = (await first).value;
  assert.equal(added.eventType, 'rename');
  assert.ok(Buffer.isBuffer(added.filename));
  assert.equal(added.filename.toString(), 'tmp/key');
  v.appendFileSync('/db/tmp/key', 'bc');
  const changed = (await it.next()).value;
  assert.equal(changed.eventType, 'change');
  const pending = [it.next(), it.next()];
  ac.abort('end');
  await assert.rejects(pending[0], { code: 'ABORT_ERR', cause: 'end' });
  assert.equal((await pending[1]).done, true);
  assert.equal((await it.next()).done, true);
  await new Promise(resolve => {
    const file = '/db/tmp/missing';
    const a = v.watchFile(file, { interval: 10, bigint: true }, (now, before) => {
      assert.equal(before.size, 0n);
      assert.equal(now.size, 3n);
      console.log(added.filename.toString(), changed.eventType, before.size.toString(), now.size.toString());
      v.unwatchFile(file);
    });
    a.once('stop', resolve);
    v.writeFileSync(file, 'ABC');
  });
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
