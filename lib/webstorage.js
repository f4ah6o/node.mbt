// QuotaExceededError is available even with --no-webstorage.
const core = R.webCore.storage;
const exceptions = new WeakMap();
function invalid(code, message, Kind = TypeError) {
  throw Object.assign(new Kind(message), { code });
}
function asString(value) {
  if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
  return String(value);
}
function option(input, name) {
  if (input == null || !(name in input)) return null;
  const value = +input[name];
  if (!Number.isFinite(value)) {
    const reason = Number.isNaN(value) ? 'NaN' : 'Infinity';
    throw new TypeError('Cannot convert options.' + name + ' to a double: the value is ' + reason);
  }
  if (value < 0) throw new RangeError('options.' + name + ' must not be negative');
  return value;
}
function details(value) {
  if (!exceptions.has(value)) invalid('ERR_INVALID_THIS', 'Value of "this" must be of QuotaExceededError');
  return exceptions.get(value);
}
class QuotaExceededError extends DOMException {
  constructor(message = '', options = undefined) {
    super(asString(message), 'QuotaExceededError');
    const quota = option(options, 'quota');
    const requested = option(options, 'requested');
    if (quota != null && requested != null && requested < quota)
      throw new RangeError('options.requested must not be less than options.quota');
    exceptions.set(this, { quota, requested });
  }
  get quota() { return details(this).quota; }
  get requested() { return details(this).requested; }
}
Object.defineProperties(QuotaExceededError.prototype, {
  quota: { enumerable: true }, requested: { enumerable: true },
  [Symbol.toStringTag]: { value: 'QuotaExceededError', configurable: true },
});
R.packQuotaExceededError = value => exceptions.has(value)
  ? { ...details(value), message: value.message, stack: value.stack } : null;
R.unpackQuotaExceededError = ({ message, quota, requested, stack }) => {
  const options = {};
  if (quota != null) options.quota = quota;
  if (requested != null) options.requested = requested;
  const value = new QuotaExceededError(message, options);
  Object.defineProperty(value, 'stack', { value: stack, configurable: true, writable: true });
  return value;
};
Object.defineProperty(globalThis, 'QuotaExceededError', {
  value: QuotaExceededError, writable: true, configurable: true,
});

function exceeded() { throw new QuotaExceededError('Setting the value exceeded the quota'); }
class SessionStore {
  constructor() { this.clear(); }
  clear() { this.data = core.make(); }
  count() { return core.count(this.data); }
  get(key) {
    let result = null;
    core.get(this.data, key, value => { result = value; });
    return result;
  }
  put(key, value) {
    if (!core.put(this.data, key, value)) exceeded();
  }
  delete(key) { core.remove(this.data, key); }
  keys() {
    const keys = [];
    core.keys(this.data, -1, key => keys.push(key));
    return keys;
  }
  key(index) {
    let result = null;
    core.keys(this.data, index, key => { result = key; });
    return result;
  }
}

// Node v26's on-disk format stores keys and values verbatim as UTF-16LE
// BLOBs. The quota update must be atomic with each write, including writes
// from another process using the same file.
// SQLite stores the DDL text itself. Keep its layout compatible with the
// v26.15.0 storage schema (src/node_webstorage.cc, docs/notices/node.txt).
function storageTable(name, columns) {
  return 'CREATE TABLE IF NOT EXISTS ' + name + '(  ' + columns.join(',  ') + ') STRICT;';
}
function quotaTrigger(event, delta) {
  const check = event === 'DELETE' ? '' :
    "  SELECT RAISE(ABORT, 'QuotaExceeded') WHERE EXISTS (" +
    "    SELECT 1 FROM nodejs_webstorage_state WHERE total_size > max_size  );";
  return 'CREATE TRIGGER IF NOT EXISTS nodejs_quota_' + event.toLowerCase() +
    ' AFTER ' + event + ' ON nodejs_webstorage FOR EACH ROW BEGIN ' +
    '  UPDATE nodejs_webstorage_state    SET total_size = total_size ' + delta + ';' + check + 'END;';
}
const schema = [
  "PRAGMA encoding='UTF-16le';",
  'PRAGMA busy_timeout=3000;',
  'PRAGMA journal_mode=WAL;',
  'PRAGMA synchronous=NORMAL;',
  'PRAGMA temp_store=MEMORY;',
  'PRAGMA optimize;',
  storageTable('nodejs_webstorage', [
    'key BLOB NOT NULL',
    'value BLOB NOT NULL',
    'PRIMARY KEY(key)',
  ]),
  storageTable('nodejs_webstorage_state', [
    'max_size INTEGER NOT NULL DEFAULT ' + core.quota,
    'total_size INTEGER NOT NULL',
    'schema_version INTEGER NOT NULL DEFAULT 0',
    'single_row_ INTEGER NOT NULL DEFAULT 1 CHECK(single_row_ = 1)',
    'PRIMARY KEY(single_row_)',
  ]),
  quotaTrigger('INSERT', '+ OCTET_LENGTH(NEW.key) +      OCTET_LENGTH(NEW.value)'),
  quotaTrigger('UPDATE', '+       ((OCTET_LENGTH(NEW.key) + OCTET_LENGTH(NEW.value)) -' +
    '      (OCTET_LENGTH(OLD.key) + OCTET_LENGTH(OLD.value)))'),
  quotaTrigger('DELETE', '- (OCTET_LENGTH(OLD.key) +      OCTET_LENGTH(OLD.value))'),
  'INSERT OR IGNORE INTO nodejs_webstorage_state (total_size) VALUES (0);',
].join('\n');
function malformed(message) {
  invalid('ERR_INVALID_STATE', 'localStorage database is malformed: ' + message, Error);
}
// Web Storage uses the embedded database even when --no-experimental-sqlite
// removes node:sqlite from the public module registry.
const sqlite = R.builtins.sqlite;
function open(location) {
  if (!sqlite?.DatabaseSync) R.unsupported('localStorage requires node:sqlite');
  const db = new sqlite.DatabaseSync(location);
  try {
    db.exec(schema);
    const row = db.prepare('SELECT schema_version, typeof(schema_version) AS kind FROM nodejs_webstorage_state').get();
    if (row?.kind !== 'integer') malformed('expected schema_version to be an integer');
    if (row.schema_version > 1)
      invalid('ERR_INVALID_STATE', 'localStorage was created with a newer version of Node.js', Error);
    if (row.schema_version < 1) db.exec('UPDATE nodejs_webstorage_state SET schema_version = 1');
    return db;
  } catch (error) {
    try { db.close(); } catch {}
    throw error;
  }
}
function encode(value) { return Buffer.from(value, 'utf16le'); }
function decode(row, field) {
  const bytes = row[field];
  if (!(bytes instanceof Uint8Array)) malformed('expected ' + field + ' to be a blob');
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf16le');
}
class LocalStore {
  constructor(location) {
    this.location = location;
    this.cache = new Map();
  }
  statement(sql) {
    this.db ??= open(this.location);
    if (!this.cache.has(sql)) this.cache.set(sql, this.db.prepare(sql));
    return this.cache.get(sql);
  }
  clear() { this.statement('DELETE FROM nodejs_webstorage').run(); }
  count() { return this.statement('SELECT COUNT(*) AS n FROM nodejs_webstorage').get().n; }
  get(key) {
    const row = this.statement('SELECT value FROM nodejs_webstorage WHERE key=?').get(encode(key));
    return row ? decode(row, 'value') : null;
  }
  put(key, value) {
    try {
      this.statement('INSERT INTO nodejs_webstorage(key,value) VALUES(?,?) ' +
        'ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(encode(key), encode(value));
    } catch (error) {
      if (error.message?.includes('QuotaExceeded')) exceeded();
      throw error;
    }
  }
  delete(key) { this.statement('DELETE FROM nodejs_webstorage WHERE key=?').run(encode(key)); }
  keys() {
    return this.statement('SELECT key FROM nodejs_webstorage ORDER BY key').all().map(row => decode(row, 'key'));
  }
  key(index) {
    const row = this.statement('SELECT key FROM nodejs_webstorage ORDER BY key LIMIT 1 OFFSET ?').get(index);
    return row ? decode(row, 'key') : null;
  }
}

const stores = new WeakMap();
function backend(object) {
  const store = stores.get(object);
  if (!store) throw new TypeError('Illegal invocation');
  return store;
}
function required(name, args, count) {
  if (args.length < count) invalid('ERR_MISSING_ARGS', "Failed to execute '" + name +
    "' on 'Storage': " + count + ' argument' + (count > 1 ? 's' : '') + ' required');
}
function Storage() { invalid('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor', Error); }
const methods = {
  clear() { backend(this).clear(); },
  getItem(...args) {
    const store = backend(this);
    required('getItem', args, 1);
    return store.get(asString(args[0]));
  },
  key(...args) {
    const store = backend(this);
    required('key', args, 1);
    const index = args[0] | 0;
    return index < 0 ? null : store.key(index);
  },
  removeItem(...args) {
    const store = backend(this);
    required('removeItem', args, 1);
    store.delete(asString(args[0]));
  },
  setItem(...args) {
    const store = backend(this);
    required('setItem', args, 2);
    store.put(asString(args[0]), asString(args[1]));
  },
};
const prototype = Object.create(Object.prototype, {
  length: { enumerable: true, get() { return backend(this).count(); } },
});
Object.assign(prototype, methods);
Object.defineProperty(prototype, 'constructor', { value: Storage, configurable: true, writable: true });
Storage.prototype = prototype;

// Stored string keys never obscure a method on the prototype chain.
// Symbols are ordinary per-wrapper properties and do not enter the store.
function visible(target, key) {
  const proto = Reflect.getPrototypeOf(target);
  return typeof key === 'string' && !(proto && key in proto);
}
const traps = {
  get(target, key, receiver) {
    if (!visible(target, key)) return Reflect.get(target, key, receiver);
    return backend(target).get(key) ?? undefined;
  },
  set(target, key, value) {
    if (typeof key === 'symbol') return Reflect.set(target, key, value);
    backend(target).put(key, asString(value));
    return true;
  },
  has(target, key) {
    if (!visible(target, key)) return Reflect.has(target, key);
    return backend(target).get(key) !== null;
  },
  getOwnPropertyDescriptor(target, key) {
    if (!visible(target, key)) return Reflect.getOwnPropertyDescriptor(target, key);
    const value = backend(target).get(key);
    if (value !== null) return { value, writable: true, enumerable: true, configurable: true };
  },
  defineProperty(target, key, descriptor) {
    if (typeof key === 'symbol') return Reflect.defineProperty(target, key, descriptor);
    if (Object.hasOwn(descriptor, 'value')) backend(target).put(key, asString(descriptor.value));
    return true;
  },
  deleteProperty(target, key) {
    if (typeof key === 'symbol') return Reflect.deleteProperty(target, key);
    backend(target).delete(key);
    return true;
  },
  ownKeys(target) {
    const keys = backend(target).keys();
    for (const key of Reflect.ownKeys(target))
      if (!Reflect.getOwnPropertyDescriptor(target, key).configurable) keys.push(key);
    return keys;
  },
  preventExtensions() { return false; },
};
function create(store) {
  const target = Object.create(prototype);
  const proxy = new Proxy(target, traps);
  stores.set(target, store);
  stores.set(proxy, store);
  return proxy;
}
function lazy(name, enumerable, make) {
  let initialized = false, value;
  Object.defineProperty(globalThis, name, {
    configurable: true, enumerable,
    get() {
      if (!initialized) { value = make(); initialized = true; }
      return value;
    },
    set(next) { value = next; initialized = true; },
  });
}
R.installWebStorage = function installWebStorage() {
  if (R.webStorageEnabled === false) return;
  Object.defineProperty(globalThis, 'Storage', { value: Storage, writable: true, configurable: true });
  lazy('sessionStorage', true, () => create(new SessionStore()));
  const location = R.localStorageFile;
  lazy('localStorage', !!location, () => {
    if (!location) {
      process.emitWarning('localStorage is not available because --localstorage-file was not provided.',
        'ExperimentalWarning');
      return undefined;
    }
    return create(new LocalStore(location));
  });
};
