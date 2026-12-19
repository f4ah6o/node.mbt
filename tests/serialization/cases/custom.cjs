'use strict';

const assert = require('node:assert/strict');
const { readFileSync, writeFileSync } = require('node:fs');
const { Serializer, Deserializer } = require('node:v8');
const [, , command, filename] = process.argv;

class Writer extends Serializer {
  constructor() {
    super();
    this._setTreatArrayBufferViewsAsHostObjects(true);
  }
  _writeHostObject(view) {
    this.writeUint32(view.byteLength);
    this.writeRawBytes(view);
    this.writeValue({ description: 'bytes' });
  }
}
class Reader extends Deserializer {
  _readHostObject() {
    const data = this.readRawBytes(this.readUint32());
    return { data, meta: this.readValue() };
  }
}

if (command === 'write') {
  const view = Uint8Array.of(1, 2, 3, 4).subarray(1, 3);
  const writer = new Writer();
  writer.writeHeader();
  writer.writeValue({ view, again: view });
  writeFileSync(filename, writer.releaseBuffer());
  console.log('custom written');
} else {
  const reader = new Reader(readFileSync(filename));
  reader.readHeader();
  const result = reader.readValue();
  assert.equal(result.view, result.again);
  assert.deepEqual([...result.view.data], [2, 3]);
  assert.equal(result.view.meta.description, 'bytes');
  console.log('custom read');
}
