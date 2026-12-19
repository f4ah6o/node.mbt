'use strict';
const yaml = require('yaml');
const document = yaml.parseDocument(process.argv[2], { merge: true });
if (document.errors.length) throw document.errors[0];
document.setIn(['box', 'title'], process.argv[3]);
console.log(JSON.stringify(yaml.parse(document.toString(), { merge: true })));
