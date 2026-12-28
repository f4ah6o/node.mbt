'use strict';
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const print = (...values) => console.log(JSON.stringify(values));
const scoped = text => typeof text === 'string' ? text.replaceAll(process.cwd(), '$cwd') : text;
const decode = value => Buffer.isBuffer(value) ? ['buffer', scoped(value.toString())] : scoped(value);
const failed = error => [error.name, error.code, error.syscall, decode(error.path), decode(error.dest),
  scoped(error.message)];

async function attempt(method, ...args) {
  let called = false, output;
  try {
    if (method === 'sync') output = fs.realpathSync(...args);
    else if (method === 'nativeSync') output = fs.realpathSync.native(...args);
    else if (method === 'promise') {
      called = true;
      output = await fs.promises.realpath(...args);
    } else {
      output = await new Promise((resolve, reject) => {
        const convert = method === 'callback' ? fs.realpath : fs.realpath.native;
        convert(...args, (error, result) => error ? reject(error) : resolve(result));
        called = true;
      });
    }
    return ['ok', decode(output)];
  } catch (error) {
    return [called ? 'async' : 'sync', ...failed(error)];
  }
}

async function main() {
  fs.mkdirSync('cases/sub/dir', { recursive: true });
  fs.writeFileSync('cases/sub/dir/δ', 'hello');
  fs.writeFileSync('cases/sub/φ', 'hello');
  fs.symlinkSync('sub/dir', 'cases/here');
  fs.symlinkSync('here/../φ', 'cases/there');
  fs.symlinkSync('missing', 'cases/dead');
  fs.symlinkSync('right', 'cases/left');
  fs.symlinkSync('left', 'cases/right');
  fs.symlinkSync('.', 'cases/current');
  fs.symlinkSync(process.cwd() + '/cases/sub', 'cases/absolute');
  const named = 'cases/here/δ';
  const badBytes = Buffer.concat([Buffer.from('cases/'), Buffer.from([254])]);
  fs.writeFileSync(badBytes, 'test');
  const samples = [
    '.', '', '/', '///', './cases/.', 'cases//sub///dir', 'cases/sub/dir/δ', 'cases/sub/dir/δ/',
    'cases/sub/dir/δ/.', 'cases/sub/dir/δ/..', 'cases/sub/dir/δ/bad', 'cases/dead', 'cases/dead/file',
    'cases/not/found', 'cases/there', 'cases/here/../φ', 'cases/here/../dir/δ',
    'cases/current/current/there', 'cases/absolute/dir/../φ',
    'cases/left', 'cases/left/child', 'cases/none/..', 'cases//none//not',
    Buffer.from(named), badBytes, new Uint8Array(Buffer.from(named)), pathToFileURL(named),
    1, null, undefined, {}, false, { toString: () => named }, 'cases/\0'
  ];
  for (const kind of ['sync', 'nativeSync', 'callback', 'nativeCallback', 'promise']) {
    for (const [index, file] of samples.entries()) print(kind, index, ...await attempt(kind, file));
    for (const encoding of ['utf8', 'utf-8', 'buffer', 'latin1', 'base64', 'hex', 'utf16le', 'raw', null]) {
      const row = await attempt(kind, named, { encoding });
      if (row[0] === 'ok' && ['base64', 'hex', 'utf16le'].includes(encoding)) {
        row[1] = row[1] === Buffer.from(process.cwd() + '/cases/sub/dir/δ').toString(encoding);
      }
      print(kind, named, encoding, ...row);
    }
  }
  fs.unlinkSync('cases/absolute');
  for (const method of ['sync', 'callback', 'promise']) {
    const types = [undefined, null, 'file', 'dir', 'junction', false, 0, {}, 'other', ''];
    for (const [index, type] of types.entries()) {
      const link = 'cases/link-' + method + '-' + index;
      let called = false;
      try {
        if (method === 'sync') fs.symlinkSync('sub', link, type);
        else if (method === 'promise') {
          called = true;
          await fs.promises.symlink('sub', link, type);
        } else await new Promise((resolve, reject) => {
          fs.symlink('sub', link, type, error => error ? reject(error) : resolve());
          called = true;
        });
        print(method, 'symlink', index, fs.readlinkSync(link));
      } catch (error) {
        print(method, 'symlink', index, called ? 'async' : 'sync', ...failed(error));
      }
    }
  }
  for (const fn of [fs.realpathSync, fs.realpath]) {
    print('identity', fn === fn.native, fn.native.native === undefined, fn.length, fn.native.length);
  }
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
