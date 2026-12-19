'use strict';

const b = require('node:buffer');
const texts = ['A\0☃🙃', 'é', '\ud812x\udca0', '\ufeffABC', 'deadzzff', 'ABC', 'a_/-+b==', 'a W! Q='];
for (const enc of ['utf8', 'UTF-8', 'ucs-2', 'utf16le', 'ascii', 'binary', 'latin1', 'hex', 'base64', 'base64url']) {
  const rows = texts.map(text => {
    const buf = Buffer.from(text, enc);
    const limited = Buffer.alloc(6, 0xdd);
    const used = limited.write(text, 1, 4, enc);
    return [Buffer.byteLength(text, enc), buf.toString('hex'), buf.toString(enc),
      Buffer.stringLength(buf, enc), used, limited.toString('hex')];
  });
  console.log(JSON.stringify([enc, Buffer.isEncoding(enc), rows]));
}
for (const hex of ['00', '7f', '80', 'e0a080', 'f09f9983', 'f49fbfbf', 'c080', 'eda0afedbfbf', 'f09f41', 'ffc5', 'efbbbf']) {
  const view = Buffer.from('41' + hex + '42', 'hex').subarray(1, -1);
  console.log(JSON.stringify([hex, view.toString(), b.isUtf8(view), b.isAscii(view), b.isLatin1(view.toString())]));
}
const binary = '\x00\xff\xfdA';
const text = Buffer.from('é❤');
console.log(JSON.stringify([atob(' \n' + btoa(binary)), b.atob === atob, b.btoa === btoa,
  b.transcode(text, 'utf8', 'ascii'), b.transcode(text, 'utf8', 'latin1'),
  b.transcode(text, 'utf8', 'utf16le'), Buffer.byteLength('😄', 'invalid'), Buffer.isEncoding('')]));
