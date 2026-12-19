'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const zlib = require('node:zlib');
const installed = require('node:module').createRequire(path.resolve(process.argv[2], '..', 'package.json'));
const { glob } = installed('tinyglobby');

const codecs = [
  ['.gz', () => zlib.createGzip({ level: 6 }), zlib.gunzipSync],
  ['.br', () => zlib.createBrotliCompress({
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
  }), zlib.brotliDecompressSync],
];

async function build() {
  const files = await glob('public/**/*.{js,css}');
  const changed = [];
  for (const file of files.sort()) {
    const { mtime } = await fsp.stat(file);
    for (const [extension, compress, decode] of codecs) {
      const output = file + extension;
      const previous = await fsp.stat(output, { throwIfNoEntry: false });
      if (previous && previous.mtimeMs === mtime.getTime()) continue;
      const source = await fsp.open(file);
      try {
        await pipeline(source.readableWebStream(), compress(),
          fs.createWriteStream(output + '.tmp', { highWaterMark: 128, flush: true }));
      } finally {
        await source.close();
      }
      await fsp.utimes(output + '.tmp', mtime, mtime);
      await fsp.rename(output + '.tmp', output);
      const bytes = decode(await fsp.readFile(output));
      assert.ok(bytes.equals(await fsp.readFile(file)));
      changed.push(output);
    }
  }
  return changed;
}

async function prepare() {
  const css = 'public/theme/site.css';
  const js = 'public/app.js';
  await fsp.mkdir(path.dirname(css), { recursive: true });
  await fsp.writeFile(js, Array.from({ length: 4096 }, (_, i) =>
    'export const item' + i + ' = "テスト";\n').join(''));
  await fsp.writeFile(css, '.theme { color: navy }\n'.repeat(1500));
  for (const file of [css, js]) await fsp.utimes(file, 100000, 100000);
  const initial = await build();
  assert.deepEqual(initial, [js + '.gz', js + '.br', css + '.gz', css + '.br']);
  assert.deepEqual(await build(), []);
  await fsp.appendFile(css, '.update { color: gray }\n');
  await fsp.utimes(css, 100002, 100002);
  const rebuilt = await build();
  assert.deepEqual(rebuilt, [css + '.gz', css + '.br']);
  console.log(JSON.stringify([initial, rebuilt]));
}

module.exports = prepare;
if (require.main === module) {
  prepare().then(() => console.log('done')).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
