'use strict';
const fs = require('node:fs');
const print = value => console.log(JSON.stringify(value));
const view = new Uint8Array([33, 0, 0x80, 0xff, 0x41, 34]).subarray(1, 5);
fs.writeFileSync('data.bin', view, { mode: 0o600 });
const bytes = fs.readFileSync('data.bin');
print([Buffer.isBuffer(bytes), bytes.toString('hex'), fs.statSync('data.bin').size]);
bytes.subarray(1, 2)[0] = 11;
print([bytes.toString('base64'), fs.readFileSync('data.bin', 'hex')]);
fs.appendFileSync('data.bin', '00ff', { encoding: 'hex', flush: true });
print(fs.readFileSync('data.bin', { encoding: 'hex' }));
const many = Buffer.alloc(1024 * 1024 + 21, 0x63);
many[524288] = 0xfe;
many[many.length - 1] = 0x1c;
fs.writeFileSync('many.bin', many);
print([many.equals(fs.readFileSync('many.bin')), fs.readFileSync('many.bin').length]);
fs.writeFileSync('日本語', '🌙📦', 'utf8');
print(fs.readFileSync(Buffer.from('日本語'), 'utf8'));
const opaque = Buffer.from([0x61, 0xf8]);
fs.writeFileSync(opaque, 'invalid filename');
print([fs.readFileSync(opaque, 'utf8'), fs.readdirSync('.', { encoding: 'buffer' }).some(b => b.equals(opaque))]);
fs.unlinkSync(opaque);
for (const run of [
  () => fs.readFileSync('missing'),
  () => fs.readFileSync('data.bin\0'),
  () => fs.writeFileSync('data.bin', 'bad', { flag: 'wx' }),
  () => fs.readFileSync('.'),
  () => fs.readFileSync('data.bin', { encoding: 'unknown' }),
  () => fs.writeFileSync('x', null),
  () => fs.statSync(42)
]) {
  try { run(); print('unexpected success'); }
  catch (e) { print([e.code, e.syscall, e.path]); }
}
print([fs.existsSync('missing'), fs.existsSync('data.bin'), fs.statSync('missing', { throwIfNoEntry: false })]);
console.log('done');
