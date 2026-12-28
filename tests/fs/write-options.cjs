'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');

async function observe(sync, borrowed, encoding, data) {
  const events = [];
  const controller = new AbortController();
  let flushReads = 0;
  const opts = new Proxy({
    encoding, mode: '0600', flag: 'w', signal: controller.signal,
    get flush() {
      assert.equal(++flushReads, 1);
      return true;
    }
  }, {
    get(object, key) { events.push(key); return object[key]; }
  });
  const dest = borrowed ? fs.openSync('dest', 'w+') : 'dest';
  try {
    if (sync) fs.writeFileSync(dest, data, opts);
    else await new Promise((resolve, reject) => {
      fs.writeFile(dest, data, opts, err => err ? reject(err) : resolve());
      events.push('returned');
    });
    if (borrowed) assert.ok(fs.fstatSync(dest).isFile());
  } finally {
    if (borrowed) fs.closeSync(dest);
  }
  console.log(sync, borrowed, encoding, fs.readFileSync('dest').toString('hex'), events.join(','));
}

async function replaceSignal(method) {
  const opts = { flush: true, signal: new AbortController().signal };
  const open = fs.open;
  const close = fs.close;
  const events = [];
  fs.writeFileSync('replace', 'initial');
  fs.open = (file, flag, mode, done) => {
    events.push('opening');
    open(file, flag, mode, (err, fd) => {
      events.push('opened');
      opts.signal = AbortSignal.abort('during open');
      done(err, fd);
    });
  };
  fs.close = (fd, done) => {
    events.push('closing');
    close(fd, done);
  };
  try {
    const result = new Promise((resolve, reject) => {
      fs[method]('replace', 'new', opts, error => {
        events.push('callback');
        if (error) reject(error);
        else resolve();
      });
      events.push('returned');
    });
    if (method === 'writeFile') {
      await assert.rejects(result, { code: 'ABORT_ERR', cause: 'during open' });
      assert.equal(fs.readFileSync('replace', 'utf8'), '');
    } else {
      // appendFile copied the options before delegating to writeFile.
      await result;
      assert.equal(fs.readFileSync('replace', 'utf8'), 'initialnew');
    }
  } finally {
    fs.open = open;
    fs.close = close;
  }
  assert.deepEqual(events, ['opening', 'returned', 'opened', 'closing', 'callback']);
  console.log(method, events.join(','));
}

async function main() {
  for (const sync of [false, true]) {
    for (const borrowed of [false, true]) {
      for (const encoding of ['utf8', 'latin1']) {
        await observe(sync, borrowed, encoding, 'é');
        await observe(sync, borrowed, encoding, Uint16Array.of(260));
      }
    }
  }
  await replaceSignal('writeFile');
  await replaceSignal('appendFile');
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
