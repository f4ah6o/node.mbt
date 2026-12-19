// Only CommonJS modules are wrapped. ECMAScript modules go to the engine's
// module compiler, which maintains live bindings and a distinct module map.
const { path } = R.builtins;
const own = (object, name) => Object.prototype.hasOwnProperty.call(object, name);
const cache = Object.create(null);
const extensions = Object.create(null);
let main;

function error(code, message, Ctor = Error) {
  return Object.assign(new Ctor(message), { code });
}
function validID(id) {
  if (typeof id !== 'string')
    throw error('ERR_INVALID_ARG_TYPE', 'Module id must be a string', TypeError);
  if (!id) throw error('ERR_INVALID_ARG_VALUE', 'Module id must not be empty', TypeError);
}
const prefixed = new Set(['test', 'test/reporters', 'sqlite', 'sea']);
function builtin(id) {
  return typeof id === 'string' && !prefixed.has(id) &&
    own(R.builtins, id.startsWith('node:') ? id.slice(5) : id);
}
process.getBuiltinModule = function(id) {
  if (typeof id !== 'string') throw error('ERR_INVALID_ARG_TYPE', 'Invalid built-in name', TypeError);
  if (builtin(id)) return R.builtins[id.replace(/^node:/, '')];
};
function resolve(id, parent, esm = false, meta = false) {
  validID(id);
  if (builtin(id)) return esm ? 'node:' + id.replace(/^node:/, '') : id;
  if (id.startsWith('node:'))
    throw error('ERR_UNKNOWN_BUILTIN_MODULE', 'No such built-in module: ' + id);
  try {
    return R.resolve(id, parent, esm, meta);
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') {
      const stack = [];
      for (let m = cache[parent]; m && !stack.includes(m.filename); m = m.parent)
        stack.push(m.filename);
      err.requireStack = stack;
      if (stack.length) err.message += '\nRequire stack:\n- ' + stack.join('\n- ');
    }
    throw err;
  }
}
function searchPaths(from) {
  const paths = [];
  for (let p = path.resolve(from); ; p = path.dirname(p)) {
    if (path.basename(p) !== 'node_modules') paths.push(path.join(p, 'node_modules'));
    if (p === '/') break;
  }
  return paths;
}
function createRequire(parent) {
  function require(id) { return Module._load(id, parent); }
  require.resolve = (id, options) => {
    if (Array.isArray(options?.paths) && !builtin(id)) {
      let failure;
      for (const dir of options.paths) {
        try { return resolve(id, path.resolve(dir, '__resolve__.js')); }
        catch (e) { failure = e; }
      }
      throw failure || error('MODULE_NOT_FOUND', "Cannot find module '" + id + "'");
    }
    return resolve(id, parent.filename);
  };
  require.resolve.paths = id => builtin(id) ? null :
    id.startsWith('.') ? [parent.path] : parent.paths.slice();
  require.cache = cache;
  require.extensions = extensions;
  require.main = main;
  return require;
}
function Module(id = '', parent = null) {
  this.id = id;
  this.path = path.dirname(id);
  this.exports = {};
  this.filename = id;
  this.loaded = false;
  this.children = [];
  this.parent = parent;
  this.paths = searchPaths(this.path);
  if (parent) parent.children.push(this);
}
Module.Module = Module;
Module._cache = cache;
Module._extensions = extensions;
Module._nodeModulePaths = searchPaths;
Module.isBuiltin = builtin;
Object.defineProperty(Module, 'builtinModules', { enumerable: true, get: () => Object.keys(R.builtins).map(id => prefixed.has(id) ? 'node:' + id : id).sort() });
Module._resolveFilename = (id, parent) => resolve(id, parent?.filename || path.resolve('_'));
Module.createRequire = filename => {
  if (typeof filename !== 'string' || filename.startsWith('file:'))
    filename = R.builtins.url.fileURLToPath(filename);
  if (!path.isAbsolute(filename)) throw error('ERR_INVALID_ARG_VALUE', 'Expected an absolute path', TypeError);
  return createRequire(new Module(filename.endsWith('/') ? filename + 'index.js' : filename));
};
Module.prototype.require = function(id) { return Module._load(id, this); };
Module.wrapper = ['(function (exports, require, module, __filename, __dirname) { ', '\n});'];
Module.wrap = source => Module.wrapper[0] + source + Module.wrapper[1];
function strip(source) { return source.replace(/^\uFEFF/, '').replace(/^#![^\r\n]*/, ''); }
Module.prototype._compile = function(source, filename) {
  const fn = H.eval(Module.wrap(strip(source)), filename);
  fn.call(this.exports, this.exports, createRequire(this), this, filename, path.dirname(filename));
};
extensions['.js'] = (m, file) => {
  const source = R.readText(file);
  if (isModule(file, source)) m.exports = requireModule(file);
  else m._compile(source, file);
};
extensions['.json'] = (m, file) => {
  try { m.exports = JSON.parse(R.readText(file).replace(/^\uFEFF/, '')); }
  catch (e) { e.message = file + ': ' + e.message; throw e; }
};
extensions['.node'] = (m, file) => R.unsupported('native addons (' + file + ')');
Module.prototype.load = function(filename) {
  this.filename = filename;
  this.path = path.dirname(filename);
  this.paths = searchPaths(this.path);
  const loader = extensions[path.extname(filename)] || extensions['.js'];
  loader(this, filename);
  this.loaded = true;
};
function loadFile(file, parent, isMain = false) {
  if (own(cache, file)) {
    const hit = cache[file];
    if (parent && !parent.children.includes(hit)) parent.children.push(hit);
    return hit.exports;
  }
  const mod = new Module(file, parent);
  if (isMain) {
    main = process.mainModule = mod;
    mod.id = '.';
  }
  // A cycle must see the partially initialized exports. A failed load must
  // leave the next require free to try again, including the parent's edge.
  cache[file] = mod;
  try {
    mod.load(file);
    return mod.exports;
  } catch (err) {
    delete cache[file];
    if (parent) {
      const index = parent.children.indexOf(mod);
      if (index >= 0) parent.children.splice(index, 1);
    }
    throw err;
  }
}
Module._load = (id, parent, isMain = false) => {
  const file = Module._resolveFilename(id, parent, isMain);
  if (builtin(file)) {
    if (!file.startsWith('node:') && own(cache, file)) return cache[file].exports;
    return R.builtins[file.replace(/^node:/, '')];
  }
  return loadFile(file, parent, isMain);
};
R.builtins.module = Module;
const { pathToFileURL, fileURLToPath } = R.builtins.url;
let esmMain;
const virtual = new Map();
function isModule(file, source) {
  const format = R.format(file);
  if (format !== 'auto') return format === 'module';
  // Ambiguous .js files are scripts if the CommonJS wrapper compiles.
  // Do not run the script to decide: guest side effects must happen once.
  source ??= R.readText(file);
  if (!/\b(?:import|export|await)\b/.test(source)) return false;
  try { H.eval(Module.wrap(strip(source)), file, true); return false; }
  catch (e) { if (e instanceof SyntaxError) return true; throw e; }
}
const requireNamespaces = new WeakMap();
function requireModule(file) {
  const namespace = H.requireESM(pathToFileURL(file).href);
  if (own(namespace, 'module.exports')) return namespace['module.exports'];
  if (!own(namespace, 'default') || own(namespace, '__esModule')) return namespace;
  if (requireNamespaces.has(namespace)) return requireNamespaces.get(namespace);
  const result = Object.create(null);
  Object.defineProperty(result, Symbol.toStringTag, { value: 'Module' });
  Object.defineProperty(result, '__esModule', { value: true, enumerable: true });
  for (const key of Object.keys(namespace)) {
    Object.defineProperty(result, key, { get: () => namespace[key], enumerable: true });
  }
  Object.preventExtensions(result);
  requireNamespaces.set(namespace, result);
  return result;
}
function runEntry(name) {
  if (name.startsWith('/')) name = pathToFileURL(name).href;
  esmMain = name;
  // v26.15 evaluates synchronous entry graphs inline. A graph that uses
  // top-level await (or a module passed through --eval) starts as a job.
  if (!virtual.has(name) && H.requireESM(name, true) !== undefined) return;
  R.entryPending = name;
  Promise.resolve().then(() => H.importEntry(name)).then(
    () => { R.entryPending = false; },
    err => { R.entryPending = false; throw err; }
  );
}
// Module map keys are URLs. Decoding before separating the query would
// make a literal '#' or '?' in a filename indistinguishable from a suffix.
function moduleURL(name) {
  return name.startsWith('/') ? pathToFileURL(name) : new URL(name);
}
function filenameOf(url) {
  if (/%(?:2f|5c)/i.test(url.pathname))
    throw error('ERR_INVALID_MODULE_SPECIFIER', 'Encoded separator in ' + url.href, TypeError);
  const file = fileURLToPath(url);
  if (file.includes('\0')) throw error('ERR_INVALID_MODULE_SPECIFIER', 'Invalid module name', TypeError);
  return file;
}
function resolveModule(id, base, meta) {
  if (id.startsWith('/') && id === base && H.kind(id) === 1) return pathToFileURL(id).href;
  if (virtual.has(id)) return id;
  if (id.startsWith('node:')) return meta ? id : resolve(id, base, true);
  if (builtin(id)) return 'node:' + id;
  if (/^[a-z][\w+.-]*:/i.test(id) && !/^file:/i.test(id)) {
    const url = new URL(id);
    if (meta || url.protocol === 'data:') return url.href;
    throw error('ERR_UNSUPPORTED_ESM_URL_SCHEME', 'Unsupported URL scheme in ' + id);
  }
  const parent = base.startsWith('/') || /^(?:data|file):/.test(base)
    ? moduleURL(base) : pathToFileURL(path.resolve('[eval]'));
  if (/^file:/i.test(id) || /^(?:\.{1,2}\/|\/)/.test(id)) {
    if (parent.protocol === 'data:' && !/^file:/i.test(id))
      throw error('ERR_UNSUPPORTED_RESOLVE_REQUEST', 'No base URL for ' + id, TypeError);
    const url = new URL(id, parent);
    const file = filenameOf(url);
    if (meta && H.kind(file) !== 1) return url.href;
    const target = resolve(file, fileURLToPath(url), true, meta);
    const canonical = pathToFileURL(target);
    // Preserve even empty queries and fragments, which URL.search and
    // URL.hash alone cannot distinguish from absent components.
    return canonical.href + url.href.slice(('file://' + url.host + url.pathname).length);
  }
  if (parent.protocol !== 'file:')
    throw error('ERR_UNSUPPORTED_RESOLVE_REQUEST', 'No package scope for ' + id, TypeError);
  const target = resolve(id, filenameOf(parent), true, meta);
  return target.startsWith('node:') ? target : pathToFileURL(target).href;
}
R.esmResolve = (id, base) => resolveModule(id, base, false);
R.importMeta = (meta, name) => {
  const url = moduleURL(name);
  meta.url = url.href;
  meta.main = name === esmMain;
  if (url.protocol === 'file:') {
    meta.filename = filenameOf(url);
    meta.dirname = path.dirname(meta.filename);
  }
  meta.resolve = id => resolveModule(String(id), name, true);
};
function validateType(name, attrs, json, cached) {
  const type = attrs?.type;
  if (cached && (type ?? 'javascript') === (json ? 'json' : 'javascript')) return;
  if (attrs && Object.keys(attrs).some(k => k !== 'type') ||
      type !== undefined && type !== 'json')
    throw error('ERR_IMPORT_ATTRIBUTE_UNSUPPORTED', 'Unsupported import attribute', TypeError);
  if (json && type === undefined)
    throw error('ERR_IMPORT_ATTRIBUTE_MISSING', 'Module "' + name + '" needs an import attribute of "type: json"', TypeError);
  if (!json && type === 'json')
    throw error('ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE', 'Incompatible import attribute', TypeError);
}
const jsonModules = new Set();
R.validateCachedImport = (name, attributes) => validateType(name, attributes, jsonModules.has(name), true);
function parseJSON(source) { return JSON.parse(source.replace(/^\uFEFF/, '')); }
R.esmPayload = (name, attributes) => {
  let value;
  const builtinModule = name.startsWith('node:');
  if (virtual.has(name)) {
    validateType(name, attributes, false, false);
    return virtual.get(name);
  }
  if (name.startsWith('data:')) {
    const payload = moduleURL(name).pathname;
    const comma = payload.indexOf(',');
    const [mime, ...params] = payload.slice(0, comma).toLowerCase().split(';');
    const json = mime === 'application/json';
    if (comma < 0 || !json && !['text/javascript', 'application/javascript'].includes(mime))
      throw error('ERR_UNKNOWN_MODULE_FORMAT', 'Unsupported data URL', RangeError);
    validateType(name, attributes, json, false);
    const body = decodeURIComponent(payload.slice(comma + 1));
    const source = params.at(-1) === 'base64' ? Buffer.from(body, 'base64').toString() : body;
    if (!json) return source;
    const data = parseJSON(source);
    jsonModules.add(name);
    return { default: data };
  }
  if (builtinModule) {
    validateType(name, attributes, false, false);
    value = R.builtins[name.slice(5)];
  } else {
    const url = moduleURL(name);
    const file = filenameOf(url);
    const ext = path.extname(file);
    if (!['', '.mjs', '.js', '.cjs', '.json'].includes(ext))
      throw error('ERR_UNKNOWN_FILE_EXTENSION', 'Unknown file extension "' + ext + '" for ' + file, TypeError);
    validateType(name, attributes, ext === '.json', false);
    if (ext === '.json') {
      const data = url.search || url.hash ? parseJSON(R.readText(file)) : loadFile(file, null);
      jsonModules.add(name);
      return { default: data };
    }
    const source = R.readText(file);
    if (isModule(file, source)) return source;
    value = loadFile(file, null);
  }
  const exports = Object.create(null);
  exports.default = value;
  if (!builtinModule) exports['module.exports'] = value;
  if (value != null && (typeof value === 'object' || typeof value === 'function')) {
    for (const key of Object.keys(value)) {
      if (key === 'default' || key === 'module.exports' || key.includes('\0')) continue;
      // Reading every getter here would eagerly evaluate unrelated CJS exports
      // even when only the default import was requested.
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (builtinModule || (desc && 'value' in desc)) exports[key] = value[key];
    }
  }
  return exports;
};

R.start = () => {
  const args = H.argv.slice(1);
  const exe = process.execPath;
  let print = false, check = false, interactive = false, source, inputType;
  const preloads = [], imports = [];
  let test = false;
  const options = { namePatterns: [], skipPatterns: [], execArgv: [] };
  function parameter(arg) {
    const eq = arg.indexOf('=');
    if (eq !== -1) return arg.slice(eq + 1);
    if (!args.length) {
      console.error('node-mbt: ' + arg + ' requires an argument');
      process.exit(9);
    }
    const value = args.shift();
    process.execArgv.push(value);
    return value;
  }
  while (args.length) {
    const arg = args[0];
    if (arg === '--') { args.shift(); break; }
    if (arg === '-' || !arg.startsWith('-')) break;
    process.execArgv.push(args.shift());
    if (arg === '-v' || arg === '--version') {
      console.log('node.mbt ' + process.versions.node_mbt + ' (QuickJS ' + process.versions.quickjs + ')');
      return;
    }
    if (arg === '--help' || arg === '-h') {
      console.log('Usage: node-mbt [options] [script [args...]] | -e code | -p expression | -');
      console.log('  -c, --check                 check syntax without running the script');
      console.log('  -i, --interactive           enter the JavaScript REPL');
      console.log('  -r, --require module        preload a CommonJS module');
      console.log('  --import module             preload an ECMAScript module');
      console.log('  -C, --conditions name       add a package resolution condition');
      console.log('  --input-type=module|commonjs');
      console.log('  --test [files...]           run test files in separate processes');
      console.log('  --test-reporter=spec|tap|dot   --test-name-pattern=pattern');
      return;
    }
    if (arg === '-p' || arg === '--print' || arg.startsWith('--print=')) {
      print = true;
      if (!arg.includes('=') && args.length && !args[0].startsWith('-')) {
        source = parameter(arg);
        if (source.startsWith('\\-')) source = source.slice(1);
      }
      continue;
    }
    if (arg === '-pe' || arg === '-e' || arg === '--eval' || arg.startsWith('--eval=')) {
      if (arg === '-pe') print = true;
      source = parameter(arg);
      continue;
    }
    if (arg === '--input-type' || arg.startsWith('--input-type=')) {
      inputType = parameter(arg);
      if (inputType !== 'module' && inputType !== 'commonjs')
        throw error('ERR_INPUT_TYPE_NOT_ALLOWED', 'Invalid --input-type');
      continue;
    }
    const key = arg.split('=', 1)[0];
    if (key === '--require' || key === '-r' || key === '--import' || key === '--conditions' || key === '-C') {
      const value = parameter(arg);
      if (key === '-r' || key === '--require') preloads.push(value);
      else if (key === '--import') imports.push(value);
      else R.condition(value, true);
      if (arg.includes('=')) options.execArgv.push(arg);
      else options.execArgv.push(arg, value);
      continue;
    }
    if (key === '--max-old-space-size' || key === '--max_old_space_size') {
      const value = parameter(arg);
      const size = Number(value) * 1024 * 1024;
      if (!Number.isSafeInteger(size) || size <= 0) throw error('ERR_OUT_OF_RANGE', 'Invalid heap limit', RangeError);
      H.setHeapLimit(size);
      options.execArgv.push(key + '=' + value);
      continue;
    }
    if (arg === '--expose-gc' || arg === '--expose_gc') {
      R.exposeGC = true;
      Object.defineProperty(globalThis, 'gc', { value: function gc(config = undefined) {
        if (config?.execution === 'async') return new Promise(resolve => setImmediate(() => {
          H.gc();
          resolve();
        }));
        H.gc();
      }, enumerable:true, writable:true, configurable:false });
      options.execArgv.push(arg);
      continue;
    }
    if (key === '--localstorage-file') {
      R.localStorageFile = parameter(arg);
      options.execArgv.push(key + '=' + R.localStorageFile);
      continue;
    }
    if (arg === '--no-webstorage' || arg === '--webstorage') {
      R.webStorageEnabled = arg === '--webstorage';
      options.execArgv.push(arg);
      continue;
    }
    if (arg === '--no-node-snapshot') {
      // Each QuickJS realm always starts from source.
      options.execArgv.push(arg);
      continue;
    }
    if (arg === '--no-addons') {
      R.condition('node-addons', false);
      options.execArgv.push(arg);
      continue;
    }
    if (arg === '--test') { test = true; continue; }
    if (arg === '-i' || arg === '--interactive') { interactive = true; continue; }
    if (R.testOption?.(options, key, arg, parameter)) continue;
    if (arg === '-c' || arg === '--check') { check = true; continue; }
    if (arg === '--expose-internals') {
      R.builtins['internal/util'] = R.internalUtil;
      if (R.testUtils) R.builtins['internal/test_runner/utils'] = R.testUtils;
      if (R.testTagFilter) R.builtins['internal/test_runner/tag_filter'] = R.testTagFilter;
      R.builtins['internal/timers'] = {TIMEOUT_MAX: R.timeoutMax};
      continue;
    }
    if (arg === '--no-warnings') { process.noWarnings = true; options.execArgv.push(arg); continue; }
    if (arg === '--no-deprecation') { process.noDeprecation = true; options.execArgv.push(arg); continue; }
    if (arg === '--pending-deprecation') { options.execArgv.push(arg); continue; }
    console.error('node-mbt: bad option: ' + arg);
    process.exit(9);
  }
  if (check && source !== undefined) {
    console.error(exe + ': either --check or --eval can be used, not both');
    return process.exit(9);
  }
  if (R.workerExecArgv) process.execArgv = R.workerExecArgv;
  R.installWebStorage?.();
  if (test) {
    if (check || source !== undefined) throw error('ERR_INVALID_ARG_VALUE', '--test requires files or directories');
    options.preloads = preloads;
    options.imports = imports;
    return R.testCLI(args, options);
  }
  R.setupTestFile?.(options);
  const inline = !!R.workerEntryURL || source !== undefined || !args.length || args[0] === '-';
  const entry = inline ? null : path.resolve(args.shift());
  process.argv = inline ? [exe, ...args] : [exe, entry, ...args];
  if (!check && preloads.length) {
    const preload = new Module(path.resolve('internal-preload'));
    preload.id = 'internal/preload';
    for (const id of preloads) Module._load(id, preload);
  }
  if (!check && imports.length) {
    const loadPreloads = async () => {
      try {
        for (const id of imports) {
          R.entryPending = R.esmResolve(id, path.resolve('[preload]'));
          await H.importEntry(R.entryPending);
        }
      } finally {
        R.entryPending = false;
      }
      execute();
    };
    loadPreloads();
  } else execute();
  function execute() {
    if (R.workerEntryURL) return runEntry(R.workerEntryURL);
    if (!check && inline && (interactive ||
        (!args.length && source === undefined && R.builtins.tty.isatty(0)))) {
      if (inputType !== undefined) {
        console.error('Cannot specify --input-type for REPL');
        return process.exit(9);
      }
      console.log('Welcome to node.mbt ' + process.versions.node_mbt + ' (QuickJS ' + process.versions.quickjs + ').');
      console.log('Type ".help" for more information.');
      const session = R.builtins.repl.start({input:process.stdin, output:process.stdout, useGlobal:true,
        terminal:!!process.stdout.isTTY});
      if (source !== undefined) {
        const value = H.eval(strip(source), path.resolve('[eval]'), false);
        if (print) console.log(value);
      }
      session.once('exit', () => process.stdin.pause());
      return;
    }
    if (inline) {
      const isEval = source !== undefined;
      if (isEval) process._eval = source;
      else source = R.readText('-');
      const label = isEval ? '[eval]' : '[stdin]';
      const module = new Module(path.resolve(label));
      module.id = label;
      if (inputType === 'module' || (!inputType && isModule(module.filename, source))) {
        if (print) throw error('ERR_EVAL_ESM_CANNOT_PRINT', 'Cannot print ESM output');
        const filename = path.resolve('[eval1]');
        virtual.set(pathToFileURL(filename).href, source);
        if (check) H.checkModule(source, module.filename);
        else runEntry(filename);
        return;
      }
      Object.assign(globalThis, { require: createRequire(module), module, exports: module.exports,
                                 __dirname: '.', __filename: label });
      const result = H.eval(strip(source), module.filename, check);
      if (print) console.log(result);
      return;
    }
    const file = resolve(entry, path.resolve('_'));
    if (inputType) throw error('ERR_INPUT_TYPE_NOT_ALLOWED', '--input-type requires eval or stdin');
    if (isModule(file)) {
      if (check) H.checkModule(R.readText(file), file);
      else runEntry(file);
    } else if (check) H.eval(Module.wrap(strip(R.readText(file))), file, true);
    else loadFile(file, null, true);
  }
};
