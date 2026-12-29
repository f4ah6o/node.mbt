'use strict';

const { connect } = require('node:http2');
const { Duplex } = require('node:stream');
const transport = new Duplex({
  read() {},
  write(data, enc, done) {
    done();
  },
});
const session = connect('http://127.0.0.1', { createConnection: () => transport });
session.on('error', (e) => console.log('session', e.code));
session.setMaxListeners(100);
const header = { ':method': 'POST' };
function probe(label, options) {
  try {
    const stream = session.request(header, options);
    stream.on('error', (e) => console.log('stream', e.code));
    console.log(JSON.stringify([label, 'ok', stream.writableEnded]));
    stream.close();
  } catch (error) {
    console.log(JSON.stringify([label, error.name, error.code, error.message]));
  }
}
for (const [label, value] of Object.entries({
  number: 2,
  null: null,
  array: [],
  false: false,
  string: '',
  function: () => {},
  both: { parent: -1, endStream: 1 },
  inherited: Object.create({ parent: 'invalid' }),
  frozen: Object.freeze({ exclusive: true, endStream: false }),
  trailers: { waitForTrailers: 'yes' },
}))
  probe(label, value);
for (const key of ['exclusive', 'silent', 'endStream', 'parent']) {
  for (const [type, value] of Object.entries({
    null: null,
    string: 'yes',
    zero: 0,
    bool: true,
    symbol: Symbol('value'),
    array: [],
    object: {},
  }))
    probe(key + '.' + type, { [key]: value });
}
for (const [key, parent] of Object.entries({
  negative: -1,
  fraction: 1.5,
  nan: NaN,
  infinity: Infinity,
  large: 2 ** 34,
})) {
  probe('parent.' + key, { parent });
}
const calls = [];
const options = {};
for (const key of ['silent', 'unknown', 'endStream', 'parent']) {
  Object.defineProperty(options, key, {
    enumerable: true,
    get() {
      calls.push(key);
      return key === 'parent' ? -1 : null;
    },
  });
}
probe('keys', options);
console.log(JSON.stringify(calls));
session.destroy();
transport.destroy();
console.log('closed');
