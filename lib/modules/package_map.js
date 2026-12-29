// --experimental-package-map only changes how a package root is located.
// The MoonBit resolver still handles "imports", exports, conditions, module
// formats, and final path resolution for both require() and import.
const entries = Object.entries;
const parse = JSON.parse;
const { dirname, resolve } = R.builtins.path;
const { fileURLToPath, pathToFileURL } = R.builtins.url;

R.installPackageMap = function(request, read, error) {
  function load() {
    let file = resolve(request);
    function invalid(reason, cause) {
      const exc = error('ERR_PACKAGE_MAP_INVALID',
        'Invalid package-map.json at "' + file + '": ' + reason, SyntaxError);
      if (cause !== undefined) exc.cause = cause;
      throw exc;
    }
    let source, data;
    try { source = read(file, 'utf8'); }
    catch (cause) { invalid('failed to read', cause); }
    file = R.moduleRealpath(file);
    try { data = parse(source); }
    catch (cause) { invalid('invalid JSON', cause); }
    if (!data.packages || typeof data.packages !== 'object') invalid('missing "packages" object');

    const base = pathToFileURL(file);
    const targets = new Map();
    const owners = new Map();
    for (const [key, entry] of entries(data.packages)) {
      // Keep the upstream TypeError for a null entry, including its diagnostic.
      if (entry === null) throw new TypeError("Cannot destructure property 'url' of 'entry' as it is null.");
      const { url } = entry;
      const label = 'package "' + key + '" ';
      if (url === undefined) invalid(label + 'is missing "url" field');
      if (typeof url !== 'string') invalid(label + 'has invalid "url" field: expected string, got ' + typeof url);
      if (!url) invalid(label + 'has an empty "url" field');
      let location, root;
      try { location = new URL(url, base); }
      catch (cause) { invalid(label + 'has invalid url "' + url + '"', cause); }
      if (location.protocol !== 'file:')
        invalid(label + 'has unsupported URL scheme in url "' + url +
          '"; only file: URLs and relative URLs are currently supported');
      try { root = resolve(fileURLToPath(location)); }
      catch (cause) { invalid(label + 'has invalid file url "' + url + '"', cause); }
      if (owners.has(root))
        invalid('packages "' + owners.get(root).key + '" and "' + key + '" have the same url "' +
          url + '"; this will be supported in the future');
      owners.set(root, { key, deps: new Map(entries(entry.dependencies ?? {})) });
      targets.set(key, root);
    }
    return { file, owners, targets };
  }

  // Defer all I/O (and the warning) until the first bare request. Keep
  // failed initialization separate from a failure to resolve a dependency.
  let config;
  R.setDependencyMap((id, name, parent) => {
    if (!config) {
      R.internalUtil.emitExperimentalWarning('Package maps');
      config = { file: request, owners: new Map(), targets: new Map() };
      config = load();
    }
    const { owners, targets, file } = config;
    let path = resolve(parent);
    while (!owners.has(path)) {
      const next = dirname(path);
      if (next === path)
        throw error('ERR_PACKAGE_MAP_EXTERNAL_FILE',
          'Cannot resolve "' + id + '" from "' + parent +
          '": file is not within any package defined in ' + file);
      path = next;
    }
    const key = owners.get(path).deps.get(name);
    // A missing dependency has a loader-specific error, unlike an invalid key.
    if (key === undefined) return '';
    if (!targets.has(key))
      throw error('ERR_PACKAGE_MAP_KEY_NOT_FOUND', 'Package key "' + key +
        '" referenced in dependencies but not defined in ' + file);
    return targets.get(key);
  });
};
