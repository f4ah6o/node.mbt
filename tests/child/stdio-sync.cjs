'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
function run(stdio, program, extra = {}) {
  const result = spawnSync(process.execPath, ['-e', program], { stdio, ...extra });
  const { status, error, output, stdout, stderr } = result;
  console.log(JSON.stringify([status, error?.code, output,
    output?.[1] === stdout, output?.[2] === stderr]));
}
for (const fd of [3, 5, 8]) {
  const stdio = ['ignore', 'pipe', 'pipe', null];
  while (stdio.length < fd) stdio.push('ignore');
  stdio[fd] = 'pipe';
  const script = "const fs = require('fs'); fs.writeSync(" + fd +
    ", Buffer.from([0, 65, 255])); process.stdout.write('ok'); process.stderr.write('e')";
  run(stdio, script);
  run(stdio, script, { encoding: 'hex' });
}
run(['ignore', 'ignore', 'ignore', 'ignore'], '');
run(['ignore', 'pipe', 'pipe', 'pipe'],
  "require('fs').writeSync(3, Buffer.alloc(33, 97)); setTimeout(() => {}, 1500)",
  { maxBuffer: 32, encoding: 'utf8' });
const fd = fs.openSync('redirected', 'w');
try {
  run(['ignore', fd, fd], [
    "const { Writable } = require('stream')",
    "console.log(JSON.stringify([process.stdout, process.stderr].map(x =>",
    " [x.constructor.name, x instanceof Writable, x.fd, x.readable, x.writable, x.autoClose, x._type])))",
    "process.stderr.write(Buffer.from([0, 1, 255]))",
    "process.stdout.write('e29883', 'hex')",
  ].join('\n'));
} finally { fs.closeSync(fd); }
console.log(fs.readFileSync('redirected').toString('hex'));
