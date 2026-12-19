'use strict';
// Adapted input comparison, not execution of the WPT harness or its assertions.
const { URLPattern } = require('node:url');
const { readFileSync } = require('node:fs');
const data = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const keys = ['protocol', 'username', 'password', 'hostname', 'port', 'pathname', 'search', 'hash', 'hasRegExpGroups'];
for (const row of data) {
  const result = [];
  try {
    const pattern = new URLPattern(...row.pattern);
    result.push(keys.map(key => pattern[key]));
    const inputs = row.inputs ?? [];
    result.push(pattern.test(...inputs), pattern.exec(...inputs));
  } catch (error) {
    result.push(error.name, error.code);
  }
  console.log(JSON.stringify(result));
}
