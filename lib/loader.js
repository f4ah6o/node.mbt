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
function builtin(id) {
  return own(R.builtins, id.startsWith('node:') ? id.slice(5) : id);
}
function resolve(id, parent, esm = false) {
  validID(id);
  if (builtin(id)) return esm ? 'node:' + id.replace(/^node:/, '') : id;
  if (id.startsWith('node:'))
    throw error('ERR_UNKNOWN_BUILTIN_MODULE', 'No such built-in module: ' + id);
  try {
    return R.resolve(id, parent, esm);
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
Object.defineProperty(Module, 'builtinModules', { enumerable: true, get: () => Object.keys(R.builtins).sort() });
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
extensions['.js'] = (m, file) => m._compile(R.readText(file), file);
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
  if (builtin(file)) return R.builtins[file.replace(/^node:/, '')];
  return loadFile(file, parent, isMain);
};
R.builtins.module = Module;
R.start = () => {
  const args = H.argv.slice(1);
  const exe = process.execPath;
  let print = false, check = false, source;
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
      console.log('Usage: node-mbt [--check] script [args...] | -e code | -p expression | -');
      return;
    }
    if (arg === '-p' || arg === '--print' || arg === '-e' || arg === '--eval') {
      if (!args.length) { console.error(arg + ' requires an argument'); process.exit(9); }
      print = arg === '-p' || arg === '--print';
      source = args.shift();
      process.execArgv.push(source);
      break;
    }
    if (arg === '-c' || arg === '--check') { check = true; continue; }
    if (arg === '--no-warnings') { process.noDeprecation = true; continue; }
    console.error('node-mbt: bad option: ' + arg);
    process.exit(9);
  }
  if (source !== undefined || !args.length || args[0] === '-') {
    const isEval = source !== undefined;
    if (isEval) process._eval = source;
    else source = R.readText('-');
    process.argv = [exe, ...args];
    const label = isEval ? '[eval]' : '[stdin]';
    const module = new Module(path.resolve(label));
    module.id = label;
    Object.assign(globalThis, { require: createRequire(module), module, exports: module.exports,
                               __dirname: '.', __filename: label });
    const result = H.eval(strip(source), module.filename, check);
    if (print) console.log(result);
    return;
  }
  const entry = path.resolve(args.shift());
  process.argv = [exe, entry, ...args];
  const file = resolve(entry, path.resolve('_'));
  if (check) H.eval(Module.wrap(strip(R.readText(file))), file, true);
  else loadFile(file, null, true);
};
