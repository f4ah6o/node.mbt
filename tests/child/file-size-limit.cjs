'use strict';

const {spawnSync} = require('node:child_process');
const source = [
  'const fs = require("node:fs");',
  'try { fs.writeFileSync("bounded.bin", Buffer.alloc(8192, 42)); }',
  'catch (e) { console.log(e.name, e.code, e.syscall, fs.statSync("bounded.bin").size); }',
].join('\n');
// Limit just the isolated child. The outer runtime can still report a signal
// even if the child's file write is interrupted before JS regains control.
const child = spawnSync('/bin/sh',
  ['-c', 'ulimit -f 1 && exec "$1" -e "$2"', 'file-size-limit', process.execPath, source],
  {encoding:'utf8'});
console.log(JSON.stringify([child.status, child.signal, child.stdout, child.stderr]));
