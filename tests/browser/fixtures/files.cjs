'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const {pathToFileURL} = require('node:url');
const path = require('node:path');
module.exports = (async () => {
  const dir = path.resolve('data');
  const source = path.join(dir, '文.txt');
  const metadata = await fsp.stat(source);
  const listing = await fsp.readdir(dir, {withFileTypes:true});
  console.log(listing.map(x => [x.name, x.isFile(), x.isDirectory()].join(':')).sort().join(','));
  const bytes = await fsp.readFile(pathToFileURL(source));
  console.log(bytes.toString('hex'), metadata.size, metadata.isFile(), metadata.isDirectory());
  bytes.fill(0);
  console.log(fs.readFileSync(Buffer.from(source), 'utf8'), (await fsp.stat(dir)).isDirectory());
  console.log(fs.realpathSync(source) === source, fs.existsSync(source), fs.existsSync(dir + '/missing'));
  for (const file of [dir + '/missing', dir, source + '/missing'])
    try { await fsp.readFile(file); } catch (e) { console.log(e.code); }
  await new Promise((resolve, reject) =>
    fs.readFile('./data/sub/values.json', 'utf8', (e, text) => {
      if (e) return reject(e);
      process.nextTick(() => { console.log(JSON.parse(text).value); resolve(); });
    }));
})();
