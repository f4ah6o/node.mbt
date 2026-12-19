import fs from 'node:fs';
import { isMarkedAsUntransferable } from 'node:worker_threads';

const path = 'chunk.txt';
const expected = Buffer.from('one twenty-byte file');
fs.writeFileSync(path, expected);

// fetch-blob and similar packages pass fs.ReadStream chunks to a byte
// stream. Its enqueue operation detaches the original backing store.
for (const options of [{}, { end: 9 }, { highWaterMark: 5, end: 12 }]) {
  for (const fromHandle of [false, true]) {
    const stream = fromHandle ?
      (await fs.promises.open(path)).createReadStream(options) :
      fs.createReadStream(path, options);
    const chunks = [], details = [];
    for await (const data of stream) {
      details.push([data.byteLength, data.byteOffset, data.buffer.byteLength,
                    isMarkedAsUntransferable(data.buffer)]);
      const bytes = new ReadableStream({
        type: 'bytes', start(controller) {
          controller.enqueue(data);
          controller.close();
        }
      });
      const reader = bytes.getReader();
      chunks.push((await reader.read()).value);
      details.at(-1).push(data.byteLength, (await reader.read()).done);
      reader.releaseLock();
    }
    const restored = Buffer.concat(chunks);
    console.log(JSON.stringify([fromHandle, stream.bytesRead, details,
      restored.equals(expected.subarray(0, (options.end ?? expected.length) + 1))]));
  }
}
console.log('done');
