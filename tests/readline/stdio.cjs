'use strict';
const readline = require('node:readline');
const rl = readline.createInterface({ input:process.stdin, output:process.stdout, terminal:false });
rl.question('name? ', name => console.log('hello ' + name));
rl.on('line', text => console.log(JSON.stringify(text)));
rl.once('close', () => console.log('complete'));
