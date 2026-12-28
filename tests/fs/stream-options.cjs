'use strict';
const fs = require('node:fs');

// Override all operations, including open and close, to isolate constructor
// validation and the public properties visible before the first I/O turn.
const api = {
  open(file, flags, mode, cb) { process.nextTick(cb, null, 111); },
  close(fd, cb) { process.nextTick(cb); },
  read() {}, write() {}, writev() {}, fsync() {}
};
const cases = [
  {}, { fd: 111 }, { fd: -1 }, { fd: '111' }, { fd: 3.2 }, { fd: 0n }, { fd: false },
  { fd: 9999999999999 }, { fd: {} }, { fd: 111, windowsHandle: 1n }, { windowsHandle: false },
  { start: null }, { start: -1 }, { start: 2.5 }, { start: 5n }, { start: 0 }, { start: 5, end: 3 },
  { end: null }, { end: NaN }, { end: Infinity }, { end: '3' },
  { mode: 0 }, { mode: '645' }, { mode: false }, { mode: -1 }, { mode: null },
  { flags: null }, { flags: 0 }, { flags: false },
  { encoding: null }, { encoding: false }, { encoding: 'buffer' }, { encoding: 'bogus' },
  { highWaterMark: 0 }, { highWaterMark: null }, { highWaterMark: -1 },
  { autoClose: null }, { autoClose: 0 }, { autoClose: 1 }, { autoClose: false }, { autoDestroy: false },
  { flush: 1 }, { flush: '1' }, { flush: true }, { flush: false }, { flush: null }, { flush: undefined },
  { signal: null }, { signal: false },
  ...Object.keys(api).flatMap(key => [null, 'x', 0].map(value => ({ fs: { ...api, [key]: value } }))),
  ...[null, '', undefined, false, true].map(flush => ({ fs: { ...api, fsync: null }, flush })),
  { fs: { ...api, read: null, close: null } },
  { fs: { ...api, write: null, writev: null, close: null } },
  { fs: { ...api, write: 0, writev: 0 } },
  { fs: { ...api, close: null }, autoClose: false },
  { fs: { ...api, close: null }, autoClose: null }
];
for (const kind of ['createReadStream', 'createWriteStream']) {
  for (const [index, options] of cases.entries()) {
    const record = (...values) => console.log(JSON.stringify([kind, index, ...values]));
    try {
      const stream = fs[kind]('virtual', { fs: api, ...options });
      record(stream.fd, stream.start, stream.end, stream.mode, stream.flags, stream.flush,
        stream.pending, stream.autoClose, stream.readableHighWaterMark ?? stream.writableHighWaterMark,
        typeof stream._write, typeof stream._writev);
      if (options.fs?.close !== null) stream.destroy();
    } catch (error) {
      record(error.name, error.code, error.message);
    }
  }
}
console.log('done');
