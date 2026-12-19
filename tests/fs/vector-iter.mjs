// Flags: --experimental-stream-iter
import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { open, readFile } from 'node:fs/promises';
const file = await open('batch', 'w+');
const writer = file.writer({ chunkSize: 4096 });
let count = 0;
const hook = createHook({ init(id, type) { if (type === 'FSREQPROMISE') count++; } });
const parts = ['', 'first', Buffer.from(':'), 'テスト', new Uint8Array([33]), ''];
hook.enable();
await writer.writev(parts);
hook.disable();
console.log('batch', count, writer.writevSync(['x', '', 'y']), await writer.end());
await file.close();
assert.equal(await readFile('batch', 'utf8'), 'first:テスト!xy');
console.log('done');
