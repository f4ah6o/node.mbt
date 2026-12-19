'use strict';
const fs = require('node:fs');
const print = data => console.log(JSON.stringify(data));
async function run() {
  fs.mkdirSync('watch/nested', { recursive: true });
  fs.writeFileSync('watch/nested/item', 'A');
  const events = [];
  await new Promise((resolve, reject) => {
    const watcher = fs.watch('watch/nested', {encoding: 'buffer'}, (event, file) => {
      if (file?.toString() !== 'item') return;
      events.push([event, Buffer.isBuffer(file), file.toString()]);
      watcher.close();
      watcher.close();
    });
    watcher.on('error', reject);
    watcher.on('close', resolve);
    watcher.unref().ref();
    fs.appendFileSync('watch/nested/item', 'B');
  });
  print(events);
  const iterator = fs.promises.watch('watch/nested/item');
  const pending = iterator.next();
  setTimeout(() => fs.appendFileSync('watch/nested/item', 'C'), 15);
  const change = await pending;
  print([change.done, change.value.eventType, change.value.filename]);
  await iterator.return();
  await new Promise((resolve, reject) => {
    const poll = fs.watchFile('watch/nested/item', { interval: 10 }, (now, prev) => {
      if (now.size !== 4) return;
      print([prev.size, now.size, now.isFile()]);
      fs.unwatchFile('watch/nested/item');
      resolve();
    });
    poll.on('error', reject);
    setTimeout(() => fs.appendFileSync('watch/nested/item', 'D'), 80);
  });
  try { fs.watch('missing'); } catch (error) { print([error.code, error.syscall, error.filename]); }
  const controller = new AbortController();
  const next = fs.promises.watch('watch', { signal: controller.signal }).next();
  controller.abort();
  try { await next; } catch (err) { print([err.name, err.code]); }
  fs.watch('watch', { persistent: false });
  console.log('done');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
