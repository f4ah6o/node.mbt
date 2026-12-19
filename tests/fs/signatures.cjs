'use strict';
// Callback adapters use the declared argument count, including the optional
// arguments that may precede the callback when they wrap fs methods.
const fs = require('node:fs');
for (const api of [fs, fs.promises]) {
  console.log(JSON.stringify(Object.getOwnPropertyNames(api).sort().map(name => {
    const member = api[name];
    return typeof member === 'function' ? [name, member.name, member.length] : [name, typeof member];
  })));
}
fs.writeFileSync('sample', 'a');
let fd = fs.openSync('sample', 'r');
fs.close(fd);
process.on('beforeExit', () => {
  try { fs.fstatSync(fd); } catch (error) { console.log(error.code); }
  console.log('done');
});
