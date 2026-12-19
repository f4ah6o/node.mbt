'use strict';
const { createInterface } = require('node:readline');
const { PassThrough } = require('node:stream');
const { once } = require('node:events');
const fs = require('node:fs');
const log = (...values) => console.log(JSON.stringify(values));
const submit = (rl, text) => {
  rl.line = text;
  rl.cursor = text.length;
  rl.input.emit('keypress', '', { name:'enter' });
};
async function exercise(filePath, existing, pending) {
  const input = new PassThrough();
  const output = new PassThrough();
  const screen = [];
  const events = [];
  output.on('data', data => screen.push(data.toString()));
  const rl = createInterface({ input, output, terminal:true });
  for (const event of ['pause', 'resume', 'history', 'line', 'flushHistory', 'close']) {
    rl.on(event, value => events.push([event, Array.isArray(value) ? [...value] : value]));
  }
  if (existing) fs.writeFileSync(filePath, 'first\nsecond\r\nthird\n');
  const loaded = Promise.withResolvers();
  const history = ['seed'];
  rl.setupHistoryManager({
    history, size:4, filePath, removeHistoryDuplicates:true,
    onHistoryFileLoaded(err, owner) { loaded.resolve([err?.code, owner === rl]); },
  });
  log('setup', rl.history === history, rl.paused, rl.historySize);
  if (pending) submit(rl, 'during load');
  log('loaded', await loaded.promise, rl.history, rl.paused, screen.join(''));
  const available = fs.existsSync(filePath);
  if (available) {
    log('initial file', fs.readFileSync(filePath, 'utf8'), fs.statSync(filePath).mode & 0o777);
    const flushed = once(rl, 'flushHistory');
    submit(rl, 'one\n日本語');
    submit(rl, 'next');
    submit(rl, 'one\n日本語');
    await flushed;
    rl.write(null, { name:'up' });
    log('updated', rl.line, rl.history, fs.readFileSync(filePath, 'utf8'));
  }
  rl.close();
  log('events', events);
}

(async () => {
  for (const attrs of [{history:null}, {history:{}}, {historySize:-1}, {historySize:'2'}]) {
    try { createInterface({ ...attrs, terminal:true, input:new PassThrough() }).close(); }
    catch (err) { log(err.name, err.code, err.message); }
  }
  await exercise('existing.log', true, true);
  await exercise('new.log', false, false);
  await exercise('missing/history', false, false);
  console.log('complete');
})().catch(err => { console.error(err); process.exitCode = 1; });
