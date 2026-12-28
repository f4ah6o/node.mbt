'use strict';
const { execFile } = require('node:child_process');

function describe(value) {
  return Buffer.isBuffer(value) ? ['buffer', value.toString('hex')] : ['string', value];
}

function run(options, override, code = "process.stdout.write('éあx')") {
  return new Promise(resolve => {
    const child = execFile(process.execPath, ['-e', code], options, (err, out, stderr) => {
      resolve([err && [err.name, err.code, err.timedOut, err.message.replaceAll(process.execPath, '<exe>')],
        child.timedOut, child.stdout.readableEncoding, child.stderr.readableEncoding,
        describe(out), describe(stderr)]);
    });
    if (override !== undefined) child.stdout.setEncoding(override);
  });
}

(async () => {
  for (const encoding of ['utf8', undefined, null, 'wrong', 'latin1', 'hex', 'base64', 'buffer']) {
    for (const limit of ['default', undefined, null, 0, 1, 2, 3, 4, 5, 6, 7, Infinity]) {
      const options = { encoding };
      if (limit !== 'default') options.maxBuffer = limit;
      console.log(JSON.stringify([String(encoding), String(limit), await run(options)]));
    }
  }
  for (const encoding of ['utf8', null, 'hex']) {
    for (const override of ['utf8', 'hex']) {
      console.log(JSON.stringify([encoding, override, await run({ encoding }, override)]));
    }
  }
  console.log(JSON.stringify(await run({}, undefined, 'process.exit(5)')));
  console.log(JSON.stringify(await run({ timeout: 150 }, undefined, 'setTimeout(() => {}, 5000)')));
  console.log(JSON.stringify(await run({ maxBuffer: 2 }, undefined, "process.stderr.write('éあx')")));
})().catch(err => { console.error(err); process.exitCode = 1; });
