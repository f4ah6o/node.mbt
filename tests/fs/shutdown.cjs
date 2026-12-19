'use strict';
const fs = require('node:fs');
fs.writeFileSync('data', 'A');
for (let i = 0; i < 64; i++) {
  fs.readFile('data', () => console.log('late read'));
  fs.stat('missing', () => console.log('late stat'));
}
console.log('done');
process.exit(17);
