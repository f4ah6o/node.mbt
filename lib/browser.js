// Synchronous CommonJS with a read-only virtual filesystem. Guest functions run
// in the caller's realm. Only use trusted files in an isolated frame or worker.
(function () {
  'use strict';
  function run({files, readText, cwd = '/', entry, args = [], env = {}}) {
    if (typeof entry !== 'string' || !entry.startsWith('/') || !cwd.startsWith('/'))
      throw new TypeError('Absolute entry and cwd required');
    const paths = new Set(Array.isArray(files) ? files : Object.keys(files));
    const directories = new Set(['/']);
    for (let path of paths) {
      if (!path.startsWith('/') || path.includes('\0')) throw new TypeError('Invalid virtual path');
      while (path.lastIndexOf('/') > 0) {
        path = path.slice(0, path.lastIndexOf('/'));
        directories.add(path);
      }
    }
    const names = ['__nodeMbt', 'process', 'global', 'console', 'Buffer', 'TextEncoder',
      'TextDecoder', 'atob', 'btoa', 'Blob', 'File', 'structuredClone', 'CustomEvent'];
    const saved = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
    const end = Object.freeze({});
    const result = {stdout:'', stderr:'', exit:0, reads:[]};
    const write = key => data => { result[key] += String(data); return true; };
    const log = key => (...values) => write(key)(values.map(String).join(' ') + '\n');
    const unsupported = name => { throw Object.assign(new Error(name + ' unavailable in browser host'),
                                                       {code:'ERR_NOT_IMPLEMENTED'}); };
    const H = {
      argv: ['node-mbt.browser', entry, ...args],
      cwd: () => cwd, now: () => performance.now(),
      realpath: path => path,
      kind: path => paths.has(path) ? 1 : directories.has(path) ? 2 : 0,
      readText(path) {
        if (!paths.has(path)) throw Object.assign(new Error('Missing virtual file'), {code:'ENOENT',path});
        result.reads.push(path);
        return readText ? readText(path) : files[path];
      },
      eval(source, name, check) {
        if (check) { Function(source); return; }
        return (0, eval)(source);
      },
      requireESM: () => unsupported('ESM evaluation'),
      importEntry: () => unsupported('ESM evaluation')
    };
    const R = {host:H, builtins:Object.create(null), readText:H.readText, unsupported};
    try {
      const process = {
        argv:H.argv.slice(), execPath:H.argv[0], execArgv:[], env:{...env}, cwd:H.cwd,
        platform:'browser', stdout:{write:write('stdout')}, stderr:{write:write('stderr')},
        nextTick(fn, ...args) { R.enqueue(() => fn(...args)); },
        exit(code) { result.exit = code ?? process.exitCode ?? 0; throw end; }
      };
      globalThis.process = R.builtins.process = process;
      globalThis.global = globalThis;
      globalThis.console = R.builtins.console = {
        log: log('stdout'), info:log('stdout'), warn:log('stderr'), error:log('stderr')
      };
      R.builtins.url = {
        URL, URLSearchParams,
        pathToFileURL(path) { const url = new URL('file:///'); url.pathname = path; return url; },
        fileURLToPath(value) {
          const url = new URL(value);
          if (url.protocol !== 'file:' || url.host) throw new TypeError('Local file URL required');
          return decodeURIComponent(url.pathname);
        }
      };
      /* SHARED_RUNTIME */
      R.start();
      R.ticks();
      result.exit = process.exitCode ?? 0;
    } catch (error) {
      if (error !== end) {
        result.exit = 1;
        result.stderr += String(error) + '\n';
        result.error = error.stack || String(error);
      }
    } finally {
      for (const [name, desc] of saved) {
        if (desc) Object.defineProperty(globalThis, name, desc);
        else delete globalThis[name];
      }
    }
    return result;
  }
  globalThis.NodeMbt = Object.freeze({run});
})();
