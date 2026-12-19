'use strict';
const YAML = require('yaml');
const fs = require('node:fs');
const record = YAML.parse(fs.readFileSync('sample.yaml', 'utf8'), {merge:true});
record.box.count += Number(process.argv[2]);
console.log(JSON.stringify(record));
console.log(YAML.stringify(record));
