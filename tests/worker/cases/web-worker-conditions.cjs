'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { pathToFileURL } = require('node:url');

(async () => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'worker-conditions-'));
  const write = (file, source) => fs.writeFileSync(path.join(dir, file), source);
  try {
    const pkg = 'node_modules/conditional/';
    fs.mkdirSync(path.join(dir, pkg), { recursive: true });
    write(pkg + 'package.json', JSON.stringify({
      exports: { worker: './dedicated.cjs', default: './regular.cjs' },
    }));
    write(pkg + 'dedicated.cjs', 'module.exports = "dedicated"');
    write(pkg + 'regular.cjs', 'module.exports = "regular"');
    write('thread.cjs', 'require("node:worker_threads").parentPort.postMessage(require("conditional"))');
    write('entry.js', `
      import selected from 'conditional';
      import { Worker as Thread } from 'node:worker_threads';
      const thread = new Thread(new URL('./thread.cjs', import.meta.url));
      thread.once('message', async value => {
        postMessage([selected, (await import('conditional')).default, value]);
      });
    `);
    const worker = new Worker(pathToFileURL(path.join(dir, 'entry.js')), { type: 'module' });
    try {
      const result = await new Promise((resolve, reject) => {
        worker.onerror = event => reject(event.error || new Error(event.message));
        worker.onmessage = event => resolve(event.data);
      });
      assert.deepEqual(result, ['dedicated', 'dedicated', 'regular']);
      console.log(JSON.stringify(result));
    } finally {
      worker.terminate();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
