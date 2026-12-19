'use strict';

const assert = require('node:assert/strict');
const v8 = require('node:v8');
const { Serializer, Deserializer, DefaultSerializer, DefaultDeserializer } = v8;

for (const Type of [Serializer, Deserializer]) {
  assert.throws(() => Type(), { code: 'ERR_CONSTRUCT_CALL_REQUIRED', name: 'TypeError' });
}
const serializer = new DefaultSerializer();
assert.equal(serializer instanceof Serializer, true);
assert.equal(Object.getPrototypeOf(DefaultDeserializer), Deserializer);
assert.equal(typeof serializer.writeHeader(), 'undefined');
const marker = Buffer.from('hello');
Object.defineProperty(marker, Symbol.toStringTag, { value: 'Tagged' });
serializer.writeValue({ marker, reference: marker });
serializer.writeValue(marker);
const data = serializer.releaseBuffer();
const deserializer = new DefaultDeserializer(data);
assert.equal(deserializer.readHeader(), true);
const obj = deserializer.readValue();
assert.equal(obj.marker, obj.reference);
assert.equal(obj.marker, deserializer.readValue());
assert.equal(Buffer.isBuffer(obj.marker), true);
assert.equal(obj.marker.toString(), 'hello');

const plain = new Serializer();
const wrapped = new Uint8Array(new SharedArrayBuffer(16));
plain._getSharedArrayBufferId = value => {
  assert.equal(value, wrapped.buffer);
  throw new Error('no shared storage here');
};
assert.throws(() => plain.writeValue(wrapped), /no shared storage here/);
assert.equal(v8.deserialize(v8.serialize(wrapped)).buffer instanceof ArrayBuffer, true);

const custom = new Serializer();
custom._getDataCloneError = message => new TypeError('custom ' + message);
assert.throws(() => custom.writeValue(new Proxy({}, {})), /custom #<Object> could not be cloned/);
for (const value of [Symbol('token'), new Map([[1, () => 1]]), new WeakMap(), new WeakSet(), Promise.resolve()]) {
  assert.throws(() => v8.serialize(value), /could not be cloned/);
}
for (const bytes of [Buffer.alloc(0), Buffer.from([255, 18]), Buffer.from([255, 15])]) {
  assert.throws(() => v8.deserialize(bytes), /Unable to deserialize cloned data/);
}
for (const value of [null, 1, 'hello', {}, new ArrayBuffer(1)]) {
  assert.throws(() => new Deserializer(value), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.throws(() => new Serializer().writeRawBytes(value), { code: 'ERR_INVALID_ARG_TYPE' });
}
for (const method of ['readUint32', 'readUint64', 'readDouble', 'readRawBytes']) {
  assert.throws(() => new Deserializer(Buffer.alloc(0))[method](2), /failed/);
}
const transferable = new ArrayBuffer(3);
const writer = new Serializer();
writer.writeHeader();
writer.transferArrayBuffer(99, transferable);
writer.writeValue(transferable);
assert.throws(() => v8.deserialize(writer.releaseBuffer()), /Unable to deserialize cloned data/);
const old = new Deserializer(Buffer.from('ff0d6f2203666f6f5e007b01', 'hex'));
assert.equal(old.readHeader(), true);
assert.equal(old.getWireFormatVersion(), 13);
const cycle = old.readValue();
assert.equal(cycle.foo, cycle);

console.log('public serializer API, rejected values, version 13');
