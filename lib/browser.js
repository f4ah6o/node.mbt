// CommonJS with a read-only virtual filesystem. Use a dedicated realm for
// trusted files. A pending asynchronous entry still owns that realm's globals.
(function () {
  'use strict';
  let running = false;
  function execute({files, readText, cwd = '/', entry, args = [], env = {}}, wait) {
    if (running) throw Object.assign(new Error('A guest is already running'), {code:'ERR_INVALID_STATE'});
    if (typeof entry !== 'string' || !entry.startsWith('/') || !cwd.startsWith('/'))
      throw new TypeError('Absolute entry and cwd required');
    const paths = Array.isArray(files) ? files : Object.keys(files);
    const names = ['__nodeMbt', 'process', 'global', 'console', 'Buffer', 'TextEncoder',
      'TextDecoder', 'atob', 'btoa', 'Blob', 'File', 'structuredClone', 'CustomEvent'];
    const saved = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
    const end = Object.freeze({});
    const result = {stdout:'', stderr:'', exit:0, reads:[]};
    const write = key => data => { result[key] += String(data); return true; };
    const log = key => (...values) => write(key)(values.map(String).join(' ') + '\n');
    const unsupported = name => { throw Object.assign(new Error(name + ' unavailable in browser host'),
                                                       {code:'ERR_NOT_IMPLEMENTED'}); };
    function bytes(path) {
      if (R.files.kind(path) !== 1)
        throw Object.assign(new Error('Missing virtual file'), {code:'ENOENT',path});
      result.reads.push(path);
      const data = readText ? readText(path) : files[path];
      if (typeof data === 'string' || data instanceof Uint8Array) return data;
      throw new TypeError('Expected virtual file data to be a string or Uint8Array');
    }
    const H = {
      argv: ['node-mbt.browser', entry, ...args],
      cwd: () => cwd, now: () => performance.now(),
      realpath: path => path,
      kind: path => R.files.kind(path), bytes,
      readText(path) {
        const data = bytes(path);
        return typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
      },
      eval(source, name, check) {
        if (check) { Function(source); return; }
        return (0, eval)(source);
      },
      requireESM: () => unsupported('ESM evaluation'),
      importEntry: () => unsupported('ESM evaluation')
    };
    const R = {host:H, builtins:Object.create(null), readText:H.readText, unsupported};
    running = true;
    let deferred = false, active = true, scheduled = false, rejectTick;
    const failure = wait && new Promise((_, reject) => { rejectTick = reject; });
    const capture = error => {
      if (error !== end) {
        result.exit = 1;
        result.stderr += String(error) + '\n';
        result.error = error?.stack || String(error);
      }
    };
    const restore = () => {
      active = false;
      running = false;
      for (const [name, desc] of saved) {
        if (desc) Object.defineProperty(globalThis, name, desc);
        else delete globalThis[name];
      }
    };
    try {
      const process = {
        argv:H.argv.slice(), execPath:H.argv[0], execArgv:[], env:{...env}, cwd:H.cwd,
        platform:'browser', stdout:{write:write('stdout')}, stderr:{write:write('stderr')},
        nextTick(fn, ...args) {
          if (typeof fn !== 'function') throw new TypeError('Expected a callback');
          if (!active) return;
          R.enqueue(() => fn(...args));
          if (!wait || scheduled) return;
          scheduled = true;
          queueMicrotask(() => {
            scheduled = false;
            if (active) try { R.ticks(); } catch (error) { rejectTick(error); }
          });
        },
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
      for (const path of paths) {
        if (typeof path !== 'string' || !R.files.add(path)) throw new TypeError('Invalid virtual path');
      }
      const target = R.start();
      R.ticks();
      if (wait) {
        const complete = Promise.race([target, failure]).then(() => {
          R.ticks();
          result.exit = process.exitCode ?? 0;
        }).catch(capture).finally(restore).then(() => result);
        deferred = true;
        return complete;
      }
      result.exit = process.exitCode ?? 0;
    } catch (error) {
      capture(error);
    } finally {
      if (!deferred) restore();
    }
    return result;
  }
  globalThis.NodeMbt = Object.freeze({
    run: options => execute(options, false),
    runAsync: async options => execute(options, true)
  });
})();
