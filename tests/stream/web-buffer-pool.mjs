import assert from 'node:assert/strict';
import { isMarkedAsUntransferable } from 'node:worker_threads';
import { ReadableStream } from 'node:stream/web';

for (const data of [Buffer.from('abc'), Buffer.allocUnsafe(3).fill(42),
                    Buffer.allocUnsafeSlow(3).fill(42), Buffer.alloc(3, 42)]) {
  const pooled = isMarkedAsUntransferable(data.buffer);
  const stream = new ReadableStream({ type: 'bytes', start(controller) {
    if (pooled) {
      const snapshot = [...data];
      assert.throws(() => controller.enqueue(data), err => {
        console.log('pool', err.name, err.message);
        return err instanceof TypeError;
      });
      assert.deepEqual([...data], snapshot);
    } else {
      controller.enqueue(data);
      assert.equal(data.byteLength, 0);
    }
    controller.close();
  } });
  const { value, done } = await stream.getReader().read();
  console.log('read', pooled, done, value && [...value].join(','));
}
