'use strict';
// Drive the installed executable. A preload sees the application's original
// positionals, then the main module sees the selected absolute source.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const vfs = '--experimental-vfs';
const load = '--vfs-load';
const source = 'app tree';
const target = load + '=' + source;
function run(flags, env = {}, expected = 0) {
  const child = spawnSync(process.execPath, ['--no-warnings', ...flags],
    { env: { ...process.env, ...env }, encoding: 'utf8' });
  if (child.error) throw child.error;
  assert.equal(child.status, expected, child.stderr);
  console.log(JSON.stringify([flags, child.status, child.signal]));
  process.stdout.write(child.stdout);
  process.stderr.write(child.stderr.replaceAll(process.execPath, '<exec>'));
}

fs.mkdirSync(source);
fs.writeFileSync(source + '/index.js', `
  const { getOptionValue: get } = require('internal/options');
  console.log(JSON.stringify([__filename, require.main === module, process.argv.slice(1),
    process.execArgv, get('--vfs-load'), get('[vfs_load_set]'), get('--experimental-vfs')]));
`);
const pre = `
  console.log(JSON.stringify(['before', process.argv.slice(1)]));
  process.on('warning', w => console.log(w.name, w.message));
`;
fs.writeFileSync('first.cjs', pre);
const expose = '--expose-internals';
switch (process.argv[2]) {
  case 'arguments': {
    fs.writeFileSync('after.mjs', "console.log('after', JSON.stringify(process.argv.slice(1)));");
    run([vfs, expose, '-r', './first.cjs', '--import', './after.mjs',
      load, source, './first.cjs', '--flag', 'two words']);
    run([expose, '--vfs_load=' + source, '--', '-'], { NODE_OPTIONS: vfs });
    run([target, vfs, '-p', "JSON.stringify(process.argv.slice(1))", 'x']);
    run([target, vfs, '-c']);
    break;
  }
  case 'invalid': {
    for (const args of [[target], [vfs, load], [vfs, load + '='],
      [vfs, load, '--no-warnings'], [vfs, target, load, source], [vfs, target, '--no-experimental-vfs']])
      run(args, {}, 9);
    run([vfs, target], { NODE_OPTIONS: load + '="app tree"' }, 9);
    fs.writeFileSync('catch.cjs', `
      process.on('uncaughtException', e => {
        console.log(JSON.stringify([e.name, e.code, e.message]));
        process.exitCode = 37;
      });
    `);
    for (const path of ['missing', 'first.cjs']) run([vfs, '-r', './catch.cjs', load, path], {}, 37);
    break;
  }
  case 'providers': {
    fs.writeFileSync('provider.mjs', `
      import { registerProvider, MemoryProvider, create } from 'node:vfs';
      console.log('preload volume', create({ emitExperimentalWarning: false }).mount());
      registerProvider({ name: 'old', canHandle() { throw new Error('wrong order'); }, create() {} });
      registerProvider({ name: 'new', canHandle(file, stat) {
        console.log('inspect', file, stat.isDirectory()); return true;
      }, create(file, stat) {
        const mem = new MemoryProvider();
        mem.writeFileSync('/package.json', JSON.stringify({ main: 'main.mjs' }));
        mem.writeFileSync('/main.mjs', "console.log(import.meta.url, import.meta.main, await 41 + 1)");
        return mem;
      }});
    `);
    run([vfs, '-r', './first.cjs', '--import', './provider.mjs', target, 'arg']);
    break;
  }
  case 'custom': {
    fs.writeFileSync('custom.cjs', `
      const { registerProvider, MemoryProvider } = require('node:vfs');
      class Application extends MemoryProvider {
        readFileSync(file, options) {
          const data = super.readFileSync(file, options);
          if (file !== '/answer.cjs') return data;
          return data.replace('placeholder', '42');
        }
      }
      registerProvider({
        name: 'application',
        canHandle(file, stat) { return stat.isDirectory(); },
        create() {
          const tree = new Application();
          tree.writeFileSync('/package.json', JSON.stringify({ main: 'entry.mjs' }));
          tree.writeFileSync('/answer.cjs', 'module.exports = placeholder');
          tree.writeFileSync('/entry.mjs', [
            "import { createRequire } from 'node:module';",
            "import { basename } from 'node:path';",
            "import { readFile } from 'node:fs/promises';",
            "const load = createRequire(import.meta.url);",
            "const value = load('./answer.cjs');",
            "const text = await readFile(new URL('./data', import.meta.url), 'utf8');",
            "console.log(JSON.stringify([import.meta.main, value, text,",
            "  basename(process.argv[1]), process.argv.slice(2)]));",
          ].join(' '));
          tree.writeFileSync('/data', 'mounted');
          return tree;
        },
      });
    `);
    run([vfs, '-r', './custom.cjs', target, '--', 'one', 'two words']);
    run([vfs, '--import', './custom.cjs', target, 'three']);
    break;
  }
  case 'workers': {
    fs.writeFileSync(source + '/package.json', '{"type":"module","main":"index.js"}');
    fs.writeFileSync(source + '/index.js', `
      import { Worker } from 'node:worker_threads';
      import { once } from 'node:events';
      console.log('parent', import.meta.main, import.meta.url);
      for (const execArgv of [undefined, ['--experimental-vfs','--no-warnings','--vfs-load',process.argv[1]]]) {
        const worker = new Worker(new URL('worker.js', import.meta.url), { argv: ['child'], execArgv });
        console.log(JSON.stringify(await once(worker, 'message')));
      }
    `);
    fs.writeFileSync(source + '/worker.js', `
      import { parentPort } from 'node:worker_threads';
      parentPort.postMessage([import.meta.main, import.meta.filename, process.argv.slice(1), process.execArgv]);
    `);
    fs.writeFileSync('occupied.cjs', "require('node:vfs').create().mount();");
    run([vfs, '-r', './occupied.cjs', target, 'parent']);
    break;
  }
  default: throw new Error('Unknown VFS load case');
}
