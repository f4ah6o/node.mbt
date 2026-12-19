// JavaScript call conventions around the shared MoonBit path operations.
const core = R.pathCore;

function invalidPathArgument(name, expected, value) {
  let received;
  if (value == null) {
    received = String(value);
  } else if (typeof value === 'object') {
    const type = value.constructor?.name;
    if (typeof type === 'string' && type) received = 'an instance of ' + type;
    else if (Object.getPrototypeOf(value) === null) {
      received = '[Object: null prototype]' + (Object.keys(value).length ? '' : ' {}');
    } else received = '[Object]';
  } else if (typeof value === 'function') {
    received = 'function ' + value.name;
  } else {
    let literal = String(value);
    if (typeof value === 'bigint') literal += 'n';
    if (Object.is(value, -0)) literal = '-0';
    if (typeof value === 'string' || typeof value === 'symbol') {
      if (literal.length > 28) literal = literal.slice(0, 25) + '...';
      if (typeof value === 'string') {
        literal = literal.includes("'") ? JSON.stringify(literal) : "'" + literal + "'";
      }
    }
    received = 'type ' + typeof value + ' (' + literal + ')';
  }
  const err = new TypeError('The "' + name + '" argument must be of type ' +
    expected + '. Received ' + received);
  err.code = 'ERR_INVALID_ARG_TYPE';
  throw err;
}

function pathString(value, name = 'path') {
  if (typeof value !== 'string') invalidPathArgument(name, 'string', value);
  return value;
}

function currentDirectory(device) {
  const proc = typeof process !== 'undefined' ? process : undefined;
  const cwd = device && proc?.env?.['=' + device] ||
    (proc?.cwd ? proc.cwd() : H.cwd());
  if (device && cwd[2] === '\\' &&
      cwd.slice(0, 2).toLowerCase() !== device.toLowerCase()) return device + '\\';
  return cwd;
}

function makePath(windows) {
  function resolve(...paths) {
    return core.resolve(paths.length, i => pathString(paths[i], 'paths[' + i + ']'),
      currentDirectory, windows);
  }
  function toNamespacedPath(path) {
    return windows && typeof path === 'string' && path.length
      ? core.namespaced(path, resolve(path)) : path;
  }
  return {
    resolve,
    normalize(path) {
      return core.normalize(pathString(path), windows);
    },
    isAbsolute(path) {
      return core.absolute(pathString(path), windows);
    },
    join(...paths) {
      for (let i = 0; i < paths.length; i++) pathString(paths[i]);
      return core.join(paths, windows);
    },
    relative(from, to) {
      pathString(from, 'from');
      pathString(to, 'to');
      return from === to ? '' : core.relative(resolve(from), resolve(to), windows);
    },
    toNamespacedPath,
    dirname(path) {
      return core.dirname(pathString(path), windows);
    },
    basename(path, suffix) {
      if (suffix !== undefined) pathString(suffix, 'suffix');
      return core.basename(pathString(path), suffix ?? '', windows);
    },
    extname(path) {
      return core.extname(pathString(path), windows);
    },
    format(object) {
      if (object === null || typeof object !== 'object' || Array.isArray(object)) {
        invalidPathArgument('pathObject', 'object', object);
      }
      const dir = object.dir || object.root;
      const base = object.base;
      if (!dir && base) return base;
      return core.format(String(dir || ''), dir === object.root,
        String(base || ''), base ? '' : String(object.name || ''),
        base ? '' : String(object.ext || ''), windows);
    },
    parse(path) {
      const [root, dir, base, ext, name] = core.parse(pathString(path), windows);
      return { root, dir, base, ext, name };
    },
    matchesGlob(path, pattern) {
      return core.matchesGlob(pathString(path), pathString(pattern, 'pattern'), windows);
    },
    sep: windows ? '\\' : '/',
    delimiter: windows ? ';' : ':',
    win32: null,
    posix: null,
    _makeLong: toNamespacedPath,
  };
}

const posix = makePath(false);
const win32 = makePath(true);
posix.posix = win32.posix = R.builtins['path/posix'] = posix;
posix.win32 = win32.win32 = R.builtins['path/win32'] = win32;
R.builtins.path = posix;
