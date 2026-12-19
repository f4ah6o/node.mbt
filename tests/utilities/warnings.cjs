'use strict';
const { parse, Url } = require('node:url');
const { promisify } = require('node:util');

process.on('warning', warning => console.log(warning.name, warning.code));
new Url().parse('https://example.test/');
console.log(parse('https://example.test/a').pathname);
console.log(parse('https://example.test/b').pathname);
promisify(async callback => callback(null, 'done'))().then(console.log);
