const { isMainThread, threadId } = require('node:worker_threads');
const iconv = require('iconv-lite');
let initialized;
exports.setup = prefix => { initialized = prefix; };
exports.transform = async (bytes, value) => {
  if (isMainThread || !initialized) throw new Error('expected worker setup');
  const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!input.length) throw new RangeError('empty input');
  const output = iconv.decode(input, 'shift_jis');
  await new Promise(resolve => setImmediate(resolve));
  return { output: initialized + output, value: value * 2, id: threadId };
};
