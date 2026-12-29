// Each CommonJS wrapper gets its own resolver bound to its parent.
// Keep the public require frame separate from module resolution and loading.
R.makeRequireFor = function makeRequireFor(parent, main, context) {
  const { Module, hooks, resolveCJS, prefixed, defineField, extensions, cache } = context;
  function require(id) { return parent.require(id); }
  require.resolve = (id, options) => {
    if (typeof id !== 'string') throw R.invalidArgType('request', 'string', id);
    if (hooks.active) {
      const {url, file} = resolveCJS(id, parent, options, false, true);
      return url.startsWith('node:') && (id.startsWith('node:') || prefixed.has(file)) ? url : file;
    }
    return Module._resolveFilename(id, parent, false, options).toString();
  };
  require.resolve.paths = id => {
    if (typeof id !== 'string') throw R.invalidArgType('request', 'string', id);
    return Module._resolveLookupPaths(id, parent);
  };
  defineField(require, 'main', main);
  require.extensions = extensions;
  require.cache = cache;
  return require;
};
