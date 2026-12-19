'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { title } = require('./locales/ja.json');
const count = Number(fs.readFileSync(path.join(__dirname, 'assets/count.txt'), 'utf8'));
console.log(title, count * 7);
