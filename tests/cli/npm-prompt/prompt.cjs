'use strict';
const scenario = process.argv[2];
async function main() {
  if (scenario === 'template') {
    const transform = require('promzard');
    const result = await transform(require('node:path').resolve('project.cjs'));
    console.log(JSON.stringify(result));
  } else {
    const { read } = require('read');
    const line = await read({ prompt:'choose', terminal:false, default:'green' });
    console.log(JSON.stringify(line));
  }
  console.log('done');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
