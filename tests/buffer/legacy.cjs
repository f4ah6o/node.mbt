const assert = require('node:assert/strict');

for (const [label, text, hex, fragment] of [
  [' Windows-31J\t', '東京テスト', '938c8b9e836583588367', '82'],
  ['x-euc-jp', '東京テスト', 'c5ecb5fea5c6a5b9a5c8', 'a5'],
  ['iso-2022-jp', 'A東京B', '411b2442456c357e1b284242', '1b24'],
  ['big5-hkscs', '台灣', 'a578c657', 'a5'],
  ['GB2312', '中文', 'd6d0cec4', 'd6'],
  ['gb18030', '你好😀', 'c4e3bac39439fc36', '9439fc'],
  ['windows-949', '서울', 'bcadbfef', 'bc'],
]) {
  const decoder = new TextDecoder(label, { fatal: true });
  const array = Uint8Array.from(Buffer.from('00' + hex + 'ff', 'hex'));
  const view = new DataView(array.buffer, 1, array.length - 2);
  assert.equal(decoder.decode(view), text);
  for (let i = 0; i <= view.byteLength; i++) {
    const first = decoder.decode(array.subarray(1, 1 + i), { stream: true });
    const last = decoder.decode(array.subarray(1 + i, -1));
    assert.equal(first + last, text);
  }
  const partial = Buffer.from(fragment, 'hex');
  assert.equal(decoder.decode(partial, { stream: true }), '');
  assert.throws(() => decoder.decode(), { code: 'ERR_ENCODING_INVALID_ENCODED_DATA' });
  assert.equal(decoder.decode(view), text);
  console.log(decoder.encoding, text, new TextDecoder(label).decode(partial));
}

const pages = [
  'ibm866', 'iso-8859-2', 'iso-8859-3', 'iso-8859-4', 'iso-8859-5',
  'iso-8859-6', 'iso-8859-7', 'iso-8859-8', 'iso-8859-8-i', 'iso-8859-10',
  'iso-8859-13', 'iso-8859-14', 'iso-8859-15', 'iso-8859-16', 'koi8-r', 'koi8-u',
  'macintosh', 'windows-874', 'windows-1250', 'windows-1251', 'windows-1252',
  'windows-1253', 'windows-1254', 'windows-1255', 'windows-1256',
  'windows-1257', 'windows-1258', 'x-mac-cyrillic', 'x-user-defined',
];
const octets = Uint8Array.from({ length: 256 }, (_, i) => i);
for (const name of pages) {
  const plain = new TextDecoder(name);
  const fatal = new TextDecoder(name, { fatal: true });
  const text = plain.decode(octets);
  const invalid = [];
  for (let i = 0; i < octets.length; i++) {
    const byte = octets.subarray(i, i + 1);
    if (text[i] === '\ufffd') {
      assert.throws(() => fatal.decode(byte), { code: 'ERR_ENCODING_INVALID_ENCODED_DATA' });
      invalid.push(i);
    } else assert.equal(fatal.decode(byte), text[i]);
  }
  console.log(plain.encoding, Buffer.from(text).toString('base64'), JSON.stringify(invalid));
}
