'use strict';
const h2 = require('node:http2');
const { Duplex } = require('node:stream');
const sink = new Duplex({
  read() {},
  write(chunk, enc, cb) {
    cb();
  },
});
const c = h2.connect('http://127.0.0.1', { createConnection: () => sink });
c.on('error', (e) => console.log('session', e.code));
const stream = c.request({ ':method': 'POST' });
stream.on('error', (e) => console.log('stream', e.code));
function probe(name, fn) {
  try {
    console.log(name, 'accepted', String(fn()));
  } catch (e) {
    console.log(name, e.name, e.code, e.message);
  }
}
const misc = {
  bool: true,
  array: [],
  object: {},
  null: null,
  fn: () => {},
  string: '2',
  sym: Symbol('p'),
  bigint: 2n,
};
for (const [label, value] of Object.entries(misc)) {
  probe('code.' + label, () => c.goaway(value));
  probe('lastID.' + label, () => c.goaway(0, value));
  probe('opaque.' + label, () => c.goaway(0, 0, value));
  probe('window.' + label, () => c.setLocalWindowSize(value));
  probe('next.' + label, () => c.setNextStreamID(value));
  probe('stream.' + label, () => stream.close(value));
  if (typeof value !== 'function') {
    probe('callback.' + label, () => stream.close(0, value));
    probe('pong.' + label, () => c.ping(Buffer.alloc(8), value));
    probe('setting.' + label, () => c.settings({}, value));
  }
}
for (const n of [-1, 1.2, 2 ** 32, NaN, Infinity]) {
  probe('window.' + n, () => c.setLocalWindowSize(n));
  probe('stream.' + n, () => stream.close(n));
}
for (const n of [-1, 0, 2 ** 32, Infinity]) probe('next.' + n, () => c.setNextStreamID(n));
for (const size of [0, 1, 9]) {
  probe('bytes.' + size, () => c.ping(Buffer.alloc(size), null));
}
for (const shape of [true, {}, [], '12345678', new ArrayBuffer(8)]) {
  probe('type', () => c.ping(shape, null));
}
stream.destroy();
c.destroy();
sink.destroy();
console.log('closed');
