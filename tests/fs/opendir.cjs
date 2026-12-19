'use strict';
const fs = require('node:fs');
const print = value => console.log(JSON.stringify(value));
const opts = { bufferSize: 1 };
async function run() {
  fs.mkdirSync('dir/child', { recursive: true });
  for (const name of ['a', 'b', 'child/c']) fs.writeFileSync('dir/' + name, name);
  const d = fs.opendirSync('dir', opts);
  const names = [];
  for (;;) {
    const e = d.readSync();
    if (!e) break;
    names.push(e.parentPath + '/' + e.name + (e.isDirectory() ? '/' : ''));
  }
  print([d instanceof fs.Dir, d.path, names.sort()]);
  d.closeSync();
  try { d.readSync(); } catch (err) { print(err.code); }
  const dir = await fs.promises.opendir('dir', opts);
  const pending = dir.read();
  try { dir.closeSync(); } catch (err) { print(err.code); }
  try { dir.readSync(); } catch (err) { print(err.code); }
  const more = dir.read();
  const end = dir.close();
  print([(await pending) instanceof fs.Dirent, (await more) instanceof fs.Dirent]);
  await end;
  try { await dir.read(); } catch (err) { print(err.code); }
  const nested = [];
  const it = await fs.promises.opendir('dir', { recursive: true, bufferSize: 2 });
  for await (const entry of it) nested.push(entry.parentPath + '/' + entry.name);
  print(nested.sort());
  const abort = fs.opendirSync('dir');
  for await (const entry of abort) { if (entry) break; }
  try { await abort.close(); } catch (err) { print(err.code); }
  const count = await new Promise((resolve, reject) => {
    fs.opendir('dir', { encoding: 'buffer' }, (err, opened) => {
      if (err) return reject(err);
      opened.read((err, entry) => {
        if (err) return reject(err);
        opened.close(err => err ? reject(err) : resolve(Buffer.isBuffer(entry.name)));
      });
    });
  });
  print(count);
  for (const bufferSize of [0, 0.1, null, '1']) {
    try { fs.opendirSync('dir', { bufferSize }); }
    catch (err) { print(err.code); }
  }
  console.log('done');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
