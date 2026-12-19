'use strict';

const b = require('buffer');
const { StringDecoder } = require('string_decoder');
const buf = Buffer.from('abc');
const cases = {
  negative: () => Buffer.alloc(-1),
  invalidSize: () => Buffer.alloc('1'),
  fromNumber: () => Buffer.from(2),
  fromOffset: () => Buffer.from(new ArrayBuffer(3), 4),
  fromLength: () => Buffer.from(new ArrayBuffer(3), 1, 3),
  unknown: () => Buffer.from('abc', 'unknown'),
  unknownSlice: () => buf.toString('bogus'),
  unknownLength: () => Buffer.stringLength(buf, null),
  writePastEnd: () => buf.write('', 4),
  swap: () => buf.swap16(),
  short: () => buf.readUInt32BE(),
  invalidOffset: () => buf.readUInt8(1.5),
  pastEnd: () => buf.readUInt16BE(2),
  invalidWidth: () => buf.readUIntLE(0, 7),
  negativeWrite: () => buf.writeUInt8(-1),
  overflow: () => buf.writeInt16LE(0x8000),
  bigOverflow: () => Buffer.alloc(8).writeBigInt64LE(1n << 63n),
  invalidFill: () => buf.fill('gg', 'hex'),
  invalidTarget: () => buf.copy([]),
  negativeSource: () => buf.copy(Buffer.alloc(2), 0, -1),
  invalidList: () => Buffer.concat([{}]),
  invalidSearch: () => buf.indexOf({}),
  invalidInput: () => b.isAscii('x'),
  emptyDataView: () => b.isUtf8(new DataView(new ArrayBuffer(3))),
  invalidString: () => b.isLatin1(buf),
  decoderLabel: () => new StringDecoder('UTF-32'),
  decoderType: () => new StringDecoder().write(7),
  invalidWebLabel: () => new TextDecoder('no-such-label'),
  fatal: () => new TextDecoder('utf8', { fatal: true }).decode(Buffer.of(0xff)),
  fatalUtf16: () => new TextDecoder('utf-16le', { fatal: true }).decode(Buffer.of(0x00)),
  invalidBase64: () => atob('!?'),
  invalidLatin1: () => btoa('🙃'),
};
for (const [name, invoke] of Object.entries(cases)) {
  try {
    console.log(JSON.stringify([name, 'returned', invoke()]));
  } catch (error) {
    console.log(JSON.stringify([name, error.name, error.code]));
  }
}
