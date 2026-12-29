"""Offline JS-facing SQLite boundaries, including final database file hashes."""
COMMON = """const {Database, DatabaseSync, Statement, StatementSync, Session, constants, backup} =
  require('node:sqlite')
const db = new Database(':memory:')
function outcome(fn) {
  try { console.log('ok', JSON.stringify(fn())) }
  catch (e) { console.log(e.name, e.code, e.errcode, e.message) }
}
function rows(x) { console.log(JSON.stringify(x)) }
"""
CASES = {}


def case(name, body):
    CASES[name] = {'main.cjs': COMMON + body + '\nif (db.isOpen) db.close()\n'}


case('lifecycle', r"""
console.log(process.versions.sqlite, Database === DatabaseSync, Statement === StatementSync)
console.log(db.isOpen, db.isTransaction, db.location())
const stmt = db.prepare('SELECT 1 AS n')
console.log(stmt instanceof Statement, Object.getPrototypeOf(stmt.get()) === null)
db.exec('BEGIN; CREATE TABLE t(k INTEGER); INSERT INTO t VALUES (9)')
console.log(db.isTransaction)
db.exec('ROLLBACK')
outcome(() => db.prepare('SELECT * FROM t'))
db.close()
outcome(() => stmt.get())
outcome(() => db.isTransaction)
db.open()
console.log(db.isOpen, db.isTransaction)
outcome(() => stmt.run())
outcome(() => new Session())
outcome(() => new Statement())
""")

case('typed-and-bigint', r"""
db.exec('CREATE TABLE data(k INTEGER PRIMARY KEY, v BLOB, name TEXT) STRICT')
const insert = db.prepare('INSERT INTO data VALUES (?, ?, ?)')
const u = new Uint8Array([9, 2, 3, 4, 5, 6, 9])
rows(insert.run(1, Buffer.from(u).subarray(1, 4), '日本語'))
rows(insert.run(2, new DataView(u.buffer, 3, 3), 'x\u0000y'))
rows(insert.run(3, new ArrayBuffer(0), ''))
rows(db.prepare('select typeof(?) as raw, typeof(?) as view').get(new ArrayBuffer(0), new Uint8Array(0)))
const select = db.prepare('SELECT k,v,name FROM data ORDER BY k')
for (const row of select.iterate()) rows([row.k, row.v?.constructor.name, row.v && [...row.v], row.name])
insert.setReadBigInts(true)
const info = insert.run(9007199254740992n, new Uint8Array([1,2]), 'big')
console.log(typeof info.changes, typeof info.lastInsertRowid, String(info.lastInsertRowid))
outcome(() => select.all())
select.setReadBigInts(true)
select.setReturnArrays(true)
console.log(select.all().map(r => String(r[0])).join())
outcome(() => insert.run(1n << 70n, null, null))
""")

case('binding', r"""
const s = db.prepare('SELECT :a AS a, $b AS b, ? AS c, ?4 AS d, @e AS e')
rows(s.get({a:4, e:false, '$b':'abc'}, true, 99))
rows(s.get('positional'))
rows(s.get({':a':37}, undefined, 12))
console.log(s.expandedSQL)
outcome(() => s.get({missing:1}))
s.setAllowUnknownNamedParameters(true)
rows(s.get({missing:1, a:2}))
s.setAllowBareNamedParameters(false)
rows(s.get({a:3, ':a':9, '@e':true}))
const conflict = db.prepare('SELECT $x, :x')
outcome(() => conflict.get({x:1}))
outcome(() => db.prepare('SELECT ?').get(1,2))
""")

case('cursor', r"""
const s = db.prepare('SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3')
const a = s.iterate(), b = a.next()
rows([b.value, b.done, Object.getPrototypeOf(b) === null])
const other = s.iterate()
outcome(() => a.next())
rows(other.next())
rows(other.return())
rows(other.next())
rows([...s.iterate()])
for (const row of s.iterate()) { rows(row); break }
rows(s.all())
console.log(s.stat('run') > 0, s.stat('vmStep') > 0, s.stat('memused') > 0)
s.resetStats()
console.log(s.stat('run'))
s[Symbol.dispose]()
s[Symbol.dispose]()
outcome(() => s.all())
""")

case('schema', r"""
db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, value TEXT); INSERT INTO t VALUES(1, 'first')")
const s = db.prepare('select *, id+1 as total from t')
rows(s.columns())
console.log(s.sourceSQL)
rows(s.get())
db.exec('ALTER TABLE t ADD COLUMN more INTEGER DEFAULT 33')
rows(s.get())
rows(s.columns())
const d = db.prepare("select 'a' as x, 'b' as x, 12 as __proto__")
rows(d.get())
d.setReturnArrays(true)
rows(d.get())
""")

case('file', r"""
const { pathToFileURL } = require('node:url')
const path = pathToFileURL('user db.sqlite')
const w = new Database(path, {open:false, limits:{column:50}})
w.open()
w.exec("CREATE TABLE t(k INTEGER PRIMARY KEY,v); INSERT INTO t VALUES(1, 'one')")
console.log(w.limits.column, w.location().endsWith('user db.sqlite'))
w.limits.column = 40
w.close()
w.open()
console.log(w.limits.column)
w.close()
const r = new Database(Buffer.from('user db.sqlite'), {readOnly:true})
rows(r.prepare('SELECT * FROM t').all())
outcome(() => r.exec('DELETE FROM t'))
r.close()
""")

case('scalar', r"""
db.function('sum_values', {varargs:true, deterministic:true}, (...xs) => xs.reduce((a,b)=>a+b,0))
db.function('reverse_bytes', x => new Uint8Array(x).reverse())
db.function('twice', {useBigIntArguments:true}, x => x * 2n)
rows(db.prepare("select sum_values(1,2,3,4) as s, hex(reverse_bytes(x'0012ff')) as b, twice(7) as n").get())
db.function('fail_call', () => { throw new Error('failed inside fn') })
outcome(() => db.prepare('SELECT fail_call()').get())
rows(db.prepare('select 2 as n').get())
""")

case('aggregates', r"""
db.exec('CREATE TABLE t(v INTEGER); INSERT INTO t VALUES(1),(3),(9),(20)')
db.aggregate('merge_values', {start:()=>[], step:(a,x)=>[...a,x], result:a=>a.join('|')})
db.aggregate('running', {start:0,step:(a,x)=>a+x,inverse:(a,x)=>a-x})
rows(db.prepare('select merge_values(v) as csv from t').get())
rows(db.prepare('select running(v) over (order by v rows 1 preceding) as x from t').all())
rows(db.prepare('select merge_values(v) as csv from t where v < 0').get())
""")

case('sessions', r"""
const other = new Database(':memory:')
for (const target of [db,other]) target.exec('CREATE TABLE t(id PRIMARY KEY, text)')
const session = db.createSession({table:'t'})
db.exec("INSERT INTO t VALUES(1,'one'),(2,'two')")
const changes = session.changeset()
const tables = []
console.log(session instanceof Session, changes.constructor.name, session.patchset().length > 0)
console.log(other.applyChangeset(changes, {filter:name=>{tables.push(name); return true}}))
rows(tables)
rows(other.prepare('SELECT * FROM t ORDER BY id').all())
console.log(other.applyChangeset(changes))
const conflicts = []
console.log(other.applyChangeset(changes, {onConflict:code=>{
  conflicts.push(code); return constants.SQLITE_CHANGESET_OMIT
}}))
rows(conflicts)
session.close()
outcome(() => session.changeset())
other.close()
""")

case('serialize', r"""
db.exec("CREATE TABLE dogs(name); INSERT INTO dogs VALUES ('ABC')")
const data = db.serialize()
const s = db.prepare('select name from dogs')
db.exec('delete from dogs')
db.deserialize(data)
console.log(data.constructor.name, Buffer.from(data.subarray(0,15)).toString())
outcome(() => s.get())
db.exec("insert into dogs values ('new')")
rows(db.prepare('select name from dogs').all())
""")

case('authorizer', r"""
db.exec("create table records(id, value); insert into records values(1, 'one')")
const events = []
db.setAuthorizer((op, table, column, schema, trigger) => {
  events.push([op,table,column,schema,trigger])
  return op===constants.SQLITE_DELETE ? constants.SQLITE_DENY : constants.SQLITE_OK
})
rows(db.prepare('SELECT id,value FROM records').all())
outcome(() => db.exec('DELETE FROM records'))
rows(events)
rows(db.prepare('SELECT count(*) AS n FROM records').get())
""")

case('tags', r"""
const tag = db.createTagStore(2)
tag.run`CREATE TABLE todos(id INTEGER PRIMARY KEY, name TEXT)`
for (const s of ['a', 'b', "ok'!"]) tag.run`INSERT INTO todos(name) VALUES (${s})`
console.log(tag.size, tag.capacity, tag.db === db)
rows(tag.get`SELECT * FROM todos WHERE id = ${2}`)
rows(tag.all`SELECT name FROM todos ORDER BY id`)
const a = tag.iterate`SELECT id FROM todos WHERE id>${0}`
rows(a.next())
const b = tag.iterate`SELECT id FROM todos WHERE id>${1}`
outcome(() => a.next())
rows([...b])
console.log(tag.size)
tag.clear()
console.log(tag.size)
""")

CASES['backup'] = {'main.mjs': """
import {Database,backup} from 'node:sqlite'
const db = new Database(':memory:')
db.exec("CREATE TABLE images (id INTEGER PRIMARY KEY, data); INSERT INTO images VALUES (42, zeroblob(40000))")
const seen = []
const pages = await backup(db,'backup.db',{rate:2, progress:step=>seen.push(step.remainingPages)})
console.log(pages > 2, seen.length > 0, seen.every((n,i)=> n > 0 && (!i || n < seen[i-1])))
const result = new Database('backup.db', {readOnly:true})
console.log(result.prepare('SELECT length(data) AS n FROM images WHERE id=?').get(42).n)
result.close()
db.close()
"""}

case('scalar_functions', r"""
db.exec("CREATE TABLE items(id INTEGER, label TEXT, raw BLOB); INSERT INTO items VALUES (1, 'one', X'0102'), (2, NULL, X'030405')")
db.function('arity2', (a, b) => `${a}:${b}`)
db.function('sum_varargs', { varargs: true }, (...xs) => xs.reduce((acc, x) => acc + (x ?? 0), 0))
db.function('echo_null', (x) => x === null ? null : x)
db.function('big_add', { useBigIntArguments: true }, (a, b) => a + b)
db.function('blob_len', (b) => b instanceof Uint8Array ? b.byteLength : -1)
db.function('make_blob', () => new Uint8Array([9, 8, 7]))
db.function('make_view', () => new DataView(new Uint8Array([4, 5, 6, 7]).buffer, 1, 2))
db.function('boom', () => { throw new TypeError('udf-boom') })
db.function('helper_lookup', (id) => {
  const helper = db.prepare('SELECT label FROM items WHERE id = ?')
  const row = helper.get(id)
  helper.close()
  return row ? row.label : null
})
rows(db.prepare("SELECT arity2('a', 'b') AS a2, sum_varargs(1, 2, 3, 4) AS sv, echo_null(NULL) AS en").get())
{
  const st = db.prepare('SELECT big_add(9007199254740993, 2) AS b')
  st.setReadBigInts(true)
  const r = st.get()
  console.log(typeof r.b, String(r.b))
}
rows(db.prepare('SELECT blob_len(raw) AS bl, make_blob() AS mb, make_view() AS mv FROM items ORDER BY id').all())
rows(db.prepare('SELECT helper_lookup(id) AS lbl FROM items ORDER BY id').all())
outcome(() => db.prepare('SELECT arity2(1)').get())
outcome(() => db.prepare('SELECT boom()').get())
db.close()
outcome(() => db.function('after_close', () => 1))
""")


case('blob-extent', r"""
let bytes
db.function('payload', () => bytes)
const lookup = db.prepare('SELECT typeof(payload()) AS type, length(payload()) AS size')
for (const size of [0, 12, 2 ** 31 + 7, 2 ** 32 + 11]) {
  const store = new ArrayBuffer(size)
  const bind = db.prepare('SELECT typeof(?) AS type, length(?) AS size')
  for (bytes of [store, new DataView(store)]) {
    outcome(() => bind.get(bytes, bytes))
    outcome(() => lookup.get())
  }
  if (size) {
    const data = new DataView(store, size - 3, 3)
    data.setUint16(0, 0x0102)
    data.setUint8(2, 255)
    bytes = data
    outcome(() => db.prepare('SELECT hex(payload()) AS hex').get())
  }
}
bytes = Uint8Array.of(1, 2, 3).buffer
outcome(() => lookup.get())
""")


case('blob-view-state', r"""
let bytes
db.function('payload', () => bytes)
for (const action of ['shrink', 'detach', 'shadow']) {
  const store = new ArrayBuffer(6, {maxByteLength: 12})
  const typed = new Uint8Array(store, 2, 4)
  const data = new DataView(store, 2, 4)
  typed.set([10, 11, 12, 13])
  if (action === 'shrink') store.resize(3)
  if (action === 'detach') store.transfer()
  for (bytes of [store, data, typed]) {
    if (action === 'shadow') {
      Object.defineProperty(bytes, 'byteLength', {value: 0})
      Object.defineProperty(bytes, 'byteOffset', {value: 0})
    }
    outcome(() => db.prepare('SELECT typeof(?) AS t, hex(?) AS v').get(bytes, bytes))
    outcome(() => db.prepare('SELECT typeof(payload()) AS t, hex(payload()) AS v').get())
  }
}
""")


case('run-returning-metadata', r"""
db.exec('CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT)')
const attempt = db.prepare('INSERT INTO items(id) VALUES(?) RETURNING id')
rows(db.prepare('INSERT INTO items(id) VALUES(3),(5),(9) RETURNING id').run())
rows(db.prepare("UPDATE items SET value='t' WHERE id<9 RETURNING value").run())
rows(db.prepare('DELETE FROM items WHERE id=5 RETURNING id').run())
rows(db.prepare('DELETE FROM items WHERE id=7 RETURNING id').run())
let visited = 0
db.function('visit', n => { ++visited; return n })
rows([db.prepare('SELECT visit(id) FROM items ORDER BY id').run(), visited])
for (const id of [9007199254740991n, 9007199254740992n, -9007199254740993n]) {
  outcome(() => attempt.run(id))
  rows(db.prepare('SELECT count(*) AS n FROM items WHERE id=?').get(id))
  outcome(() => db.prepare('SELECT 1').run())
}
attempt.setReadBigInts(true)
const {changes, lastInsertRowid} = attempt.run(9223372036854775807n)
rows([typeof changes, String(changes), typeof lastInsertRowid, String(lastInsertRowid)])
""")


CASES['backup-state'] = {'main.cjs': COMMON + r"""
async function check(label, fn) {
  let phase = 'throw'
  try {
    const task = fn()
    phase = 'reject'
    rows([label, 'resolved', await task])
  } catch (error) {
    rows([label, phase, error.name, error.code, error.message, error.errcode])
  }
}
async function execute() {
  db.exec('CREATE TABLE books(id INTEGER PRIMARY KEY, data BLOB); INSERT INTO books VALUES(1, zeroblob(9000))')
  await check('missing', () => backup())
  await check('path', () => backup(db, 'missing/directory/backup.db'))
  await check('source', () => backup(db, 'absent.db', {source:'absent'}))
  for (const rate of [1.25, -3, 0, null, '1', 2 ** 31]) {
    await check('rate', () => backup(db, 'invalid.db', {rate}))
  }
  db.exec('BEGIN IMMEDIATE; INSERT INTO books VALUES(2, zeroblob(32))')
  const events = []
  const opts = new Proxy({
    rate: 1,
    progress: ({totalPages, remainingPages}) => events.push([totalPages, remainingPages]),
  }, {get(target, key) { events.push(key); return target[key] }})
  const done = check('copy', () => backup(db, 'copy.db', opts))
  events.push('started')
  Promise.resolve().then(() => events.push('microtask'))
  const committed = new Promise(resolve => setTimeout(() => {
    db.exec('COMMIT')
    events.push('commit')
    resolve()
  }, 30))
  await Promise.all([committed, done])
  rows(events)
  const copy = new Database('copy.db', {readOnly:true})
  outcome(() => copy.prepare('SELECT id, length(data) AS size FROM books ORDER BY id').all())
  copy.close()
  await check('during', () => backup(db, 'closed.db', {get rate() { db.close(); return 1 }}))
  await check('closed', () => backup(db, 'closed.db', {get rate() { throw Error('unexpected getter') }}))
}
execute().catch(error => { console.error(error); process.exitCode = 1 })
"""}


case('store-reopen', r"""
const tag = db.createTagStore(2)
db.exec('CREATE TABLE books(id INTEGER); INSERT INTO books VALUES(1),(2)')
rows(tag.get`SELECT id FROM books`)
const cursor = tag.iterate`SELECT id AS key FROM books`
rows(cursor.next())
db.close()
rows([tag.db === db, tag.size, tag.capacity])
outcome(() => tag.get`SELECT id FROM books`)
outcome(() => cursor.next())
db.open()
outcome(() => tag.get`SELECT id FROM books`)
rows(tag.size)
db.exec('CREATE TABLE books(id INTEGER); INSERT INTO books VALUES(99)')
rows(tag.get`SELECT id FROM books`)
rows(tag.size)
db.deserialize(db.serialize())
rows(tag.get`SELECT id FROM books`)
rows(tag.get`SELECT 1 AS one`)
rows(tag.size)
""")


case('deserialize-options', r"""
db.exec("CREATE TABLE books(title TEXT); INSERT INTO books VALUES('example')")
const source = db.serialize()
for (const action of ['shrink', 'detach', 'fixed', 'grow', 'shadow']) {
  const bytes = new ArrayBuffer(source.length, {maxByteLength:2 * source.length})
  const data = action === 'fixed' ? new Uint8Array(bytes, 0, source.length) : new Uint8Array(bytes)
  data.set(source)
  outcome(() => db.deserialize(data, {get dbName() {
    if (action === 'grow') bytes.resize(source.length + 32)
    else if (action === 'detach') bytes.transfer()
    else if (action === 'shadow') Object.defineProperty(data, 'byteLength', {value:0})
    else bytes.resize(1024)
    return 'main'
  }}))
  outcome(() => db.prepare('SELECT title FROM books').get())
}
db.close()
const options = new Proxy({}, { get() { throw Error('unexpected property read') } })
outcome(() => db.function('noop', options, () => {}))
outcome(() => db.aggregate('agg', options))
""")


case('session-conflicts', r"""
const create = 'CREATE TABLE item(k INTEGER PRIMARY KEY, v TEXT)'
db.exec(create)
const session = db.createSession()
db.exec("INSERT INTO item VALUES(1,'a'),(2,'b')")
const changes = session.changeset()
session.close()
let conversions = 0
const object = {valueOf() { conversions++; return 1 }}
for (const value of [0,1,2,3,-1,0.1,NaN,2**32,1n,true,null,'1',object,Promise.resolve(1)]) {
  const target = new Database(':memory:')
  target.exec(create + ";INSERT INTO item VALUES(2,'z')")
  const reasons = []
  try {
    rows(['ok', target.applyChangeset(changes, {onConflict(code) {
      reasons.push(code)
      return value
    }})])
  } catch (e) {
    rows([e.name, e.message, e.code, e.errcode, Object.keys(e)])
  }
  rows([reasons, target.prepare('SELECT * FROM item ORDER BY k').all()])
  target.close()
}
rows(['coercions', conversions])
""")


case('session-busy', r"""
for (const method of ['changeset','patchset']) {
  db.exec('CREATE TABLE item(k INTEGER PRIMARY KEY)')
  const source = db.createSession()
  const second = db.createSession()
  db.exec('INSERT INTO item VALUES(23)')
  let entered = false
  db.setAuthorizer(() => {
    if (!entered) {
      entered = true
      outcome(() => source.close())
      outcome(() => source[Symbol.dispose]())
      outcome(() => second.close())
      outcome(() => second.changeset())
      outcome(() => db.close())
    }
    return constants.SQLITE_OK
  })
  const data = source[method]()
  db.setAuthorizer(null)
  rows([entered, data.length, source[method]().length])
  source.close()
  second.close()
  db.exec('DROP TABLE item')
}
""")


CASES['session-gc'] = {'main.cjs': COMMON + r"""
const dc = require('node:diagnostics_channel')
let authorizations = 0, queries = 0
db.exec('CREATE TABLE item(k INTEGER PRIMARY KEY)')
db.createSession()
function collect({sql}) {
  if (sql.includes('table_xinfo')) { queries++; gc() }
}
dc.subscribe('sqlite.db.query', collect)
db.setAuthorizer((code, name) => {
  if (code === constants.SQLITE_PRAGMA && name === 'table_xinfo') {
    authorizations++
    gc()
  }
  return constants.SQLITE_OK
})
db.exec('INSERT INTO item VALUES(1)')
dc.unsubscribe('sqlite.db.query', collect)
db.setAuthorizer(null)
rows([authorizations > 0, queries > 0, db.prepare('SELECT k FROM item').get()])
db.close()
""", '__flags__': ['--expose-gc']}


SQLITE_FLAGS = r"""
const mod = require('node:module')
const {Worker, isMainThread, parentPort} = require('node:worker_threads')
function attempt(fn) {
  try { return fn() }
  catch (e) { return [e.name, e.code, e.message.split('\n')[0]] }
}
async function read() {
  const id = 'node:sqlite'
  const result = [process.execArgv, process.versions.sqlite, mod.isBuiltin(id),
    mod.builtinModules.includes(id), mod.isBuiltin('sqlite'), typeof process.getBuiltinModule(id),
    attempt(() => typeof require(id).Database), attempt(() => require.resolve(id))]
  try { result.push(typeof (await import(id)).Database) }
  catch (e) { result.push([e.name, e.code, e.message]) }
  return result
}
async function main() {
  if (!isMainThread) return parentPort.postMessage(await read())
  const on = '--experimental-sqlite', off = '--no-experimental-sqlite'
  console.log(JSON.stringify([on, off, '--sqlite'].map(k => process.allowedNodeEnvironmentFlags.has(k))))
  console.log(JSON.stringify(await read()))
  for (const execArgv of [undefined, [], [on, off], [off, on]]) {
    const result = await new Promise((resolve, reject) => {
      const w = new Worker(__filename, {execArgv})
      w.once('message', resolve)
      w.once('error', reject)
    })
    console.log(JSON.stringify(result))
  }
}
main().catch(e => { console.error(e); process.exitCode = 1 })
"""
for name, cli, env in [
    ('flags-on', '--experimental-sqlite', '--no-experimental-sqlite'),
    ('flags-off', '--no-experimental-sqlite', '--experimental-sqlite'),
]:
    CASES[name] = {'main.cjs': SQLITE_FLAGS, '__flags__': [cli], '__node_options__': env,
                   '__timeout__': 30}

CASES['flags-storage'] = {
    'main.cjs': r"""
const { register } = require('node:module')
console.log(typeof process.getBuiltinModule('node:sqlite'))
localStorage.setItem('name', 'test')
console.log(localStorage.getItem('name'))
const source = 'export function initialize() { throw Error(typeof process.getBuiltinModule("node:sqlite")) }'
try { register('data:text/javascript,' + encodeURIComponent(source)) }
catch (error) { console.log(error.name, error.message) }
""",
    '__flags__': ['--no-experimental-sqlite', '--localstorage-file=store.sqlite', '--no-warnings'],
}


case('authorizer-results', r"""
let conversions = 0
for (const code of [0, 1, 2, 3, -5, -0, 2**31, 0.1, '0', 0n, undefined, null, NaN,
                    { valueOf() { conversions++; return 0 } }]) {
  db.setAuthorizer(() => code)
  outcome(() => db.prepare('SELECT 1 AS n').all())
  outcome(() => db.exec('SELECT 1'))
}
rows(['coercions', conversions])
const thrown = new Error('stop here')
db.setAuthorizer(() => { throw thrown })
try { db.exec('SELECT 1') } catch (e) { rows(e === thrown) }
db.setAuthorizer(null)
rows(db.prepare('SELECT 2 AS n').get())
""")


case('authorizer-reopen', r"""
let seen = []
db.setAuthorizer((op, name) => {
  seen.push([op, name])
  return constants.SQLITE_DENY
})
for (let i = 0; i < 3; i++) {
  outcome(() => db.exec('SELECT 1'))
  rows(seen)
  db.close()
  outcome(() => db.setAuthorizer(12))
  db.open()
  if (i === 1) db.setAuthorizer(null)
}
db.enableLoadExtension(false)
outcome(() => db.enableLoadExtension(true))
outcome(() => db.enableLoadExtension('yes'))
outcome(() => db.loadExtension('missing'))
""")


case('authorizer-scope', r"""
db.exec('CREATE TABLE t(a); INSERT INTO t VALUES(10),(20),(30)')
const active = db.prepare('SELECT a FROM t')
const idle = db.prepare('SELECT 3 AS n')
const iter = active.iterate()
rows(iter.next())
const store = db.createTagStore()
const image = db.serialize()
const other = new Database(':memory:')
let entered = false
db.setAuthorizer(() => {
  if (!entered) {
    entered = true
    for (const test of [
      () => [db.isTransaction, db.location(), db.limits.column],
      () => [active.sourceSQL, active.columns().map(c => c.name), typeof active.stat('run')],
      () => db.limits.column = 12, () => store.all`SELECT 1`, () => db.createTagStore(),
      () => db.enableLoadExtension(false), () => db.setAuthorizer(null),
      () => db.deserialize(null),
      () => db.deserialize(image, {get dbName() { throw new Error('unexpected getter') }}),
      () => db[Symbol.dispose](), () => db.close(),
      () => iter.next(), () => iter.return(), () => active.close(), () => idle.close(),
      () => other.prepare('SELECT 42 AS n').get(),
    ]) outcome(test)
  }
  return constants.SQLITE_OK
})
db.exec('SELECT 1')
db.setAuthorizer(null)
outcome(() => iter.next())
outcome(() => iter.return().done)
outcome(() => active.close())
outcome(() => idle.get())
other.close()
""")


case('class-descriptors', r"""
const sql = require('node:sqlite')
const stmt = db.prepare('SELECT 1')
const iter = stmt.iterate()
const session = db.createSession()
const store = db.createTagStore()
function describe(obj) {
  rows(Reflect.ownKeys(obj).map(key => {
    const {configurable, enumerable, writable, get, set, value} = Object.getOwnPropertyDescriptor(obj, key)
    const info = typeof value === 'function' ? [value.name, value.length] : typeof value
    return [String(key), configurable, enumerable, writable, get?.name, set?.name, info]
  }))
}
for (const object of [sql, constants, db, stmt, iter, session, store]) describe(object)
for (const ctor of [Database, Statement, Session, store.constructor, iter.constructor]) {
  describe(ctor)
  describe(ctor.prototype)
  outcome(() => ctor())
  outcome(() => new ctor())
}
rows([iter[Symbol.iterator]() === iter, Object.getPrototypeOf(iter.constructor.prototype) === Iterator.prototype])
class Child extends Database {}
const child = new Child(':memory:')
rows([child instanceof Child, child instanceof Database, child.constructor === Child, child.isOpen])
child.close()
session.close()
""")


case('limits-reflection', r"""
const unopened = new Database(':memory:', {open: false})
const early = unopened.limits
rows(Object.keys(early))
outcome(() => early.column)
unopened.open()
rows([early === unopened.limits, early.column])
unopened.close()
const view = db.limits
const show = () => rows(Object.getOwnPropertyDescriptor(view, 'column'))
show()
for (const desc of [
  {get() { return 42 }}, {enumerable: false}, {configurable: true}, {writable: false},
  {value: 30}, {value: 32, enumerable: true, configurable: false, writable: true},
  {value: -1}, {value: -0}, {value: 7.5},
]) {
  outcome(() => Reflect.defineProperty(view, 'column', desc))
  outcome(() => Object.defineProperty(view, 'column', desc) === view)
  show()
}
view.extra = 1
Object.defineProperty(view, 'hidden', {value: 2})
view[Symbol.for('extra')] = 3
rows([Object.keys(view), Reflect.ownKeys(view).map(String)])
rows([Reflect.deleteProperty(view, 'column'), Reflect.deleteProperty(view, 'extra')])
for (const method of [Object.seal, Object.freeze, Object.preventExtensions, Reflect.preventExtensions]) {
  outcome(() => method(view))
}
rows([Object.isExtensible(view), require('node:util').types.isProxy(view)])
db.close()
outcome(() => [db.limits === view, Object.keys(db.limits), Object.keys(view)])
outcome(() => ['column' in view, Object.hasOwn(view, 'column')])
outcome(() => Object.getOwnPropertyDescriptor(view, 'column'))
outcome(() => Object.values(view))
db.open()
outcome(() => [view === db.limits, view.column, db.limits.column])
""")


case('virtual-joins', r"""
const column = (name, hidden = false) => ({name, type: 'INTEGER', hidden})
const table = {
  columns: [column('base', true), column('n'), column('delta', true), column('idx')],
  *rows(base, delta) {
    for (let idx = 0; idx < 3; ++idx) yield [(base ?? 0) + (delta ?? 1) * idx, idx]
  },
}
db.createModule('progression', table)
db.exec('CREATE VIRTUAL TABLE seq USING progression; CREATE TABLE src(b); INSERT INTO src VALUES(3),(6)')
for (const query of [
  'SELECT rowid, * FROM seq',
  'SELECT base, n, delta FROM seq WHERE delta = 4',
  'SELECT base, n, delta FROM progression WHERE base IN (3, 5) AND delta=2 ORDER BY 1, 2',
  'SELECT n FROM progression WHERE 2=base AND 3=base',
  'SELECT b, n, base FROM progression(src.b, 2) JOIN src ON src.b = base ORDER BY 1, 2',
  'SELECT a.n as x, b.n as y FROM progression(2, 3) a, progression(a.n, 2) b ORDER BY x, y',
  'INSERT INTO seq(n) VALUES(8)',
  'SELECT * FROM progression(1, 2, 3)',
]) outcome(() => db.prepare(query).all())
db.createModule('private_seq', {...table, directOnly: true})
db.exec('CREATE VIEW stored AS SELECT * FROM private_seq(1, 2)')
outcome(() => db.prepare('SELECT * FROM stored').all())
""")


case('virtual-parameters', r"""
const columns = Array.from({length: 66}, (_, i) => ({name: 'p' + i, type: 'ANY', hidden: true}))
columns.splice(3, 0, {name: 'x"quoted', type: 'TEXT'})
const inputs = []
db.createModule('wide', {
  columns, useBigIntArguments: true,
  rows(...args) {
    inputs.push(args.map(arg => typeof arg === 'bigint' ? arg + 'n' : arg))
    return [[String(args[65])]]
  },
})
const stmt = db.prepare('SELECT rowid, *, p32, p1 FROM wide WHERE p65=? AND p1=? AND p32=?')
outcome(() => stmt.all(9007199254740993n, Buffer.from([0, 255]), 'hello'))
outcome(() => stmt.all(2, null, ''))
rows(inputs)
db.createModule('zero', {
  columns: [{name: 'x', type: 'INTEGER'}, {name: 'n', type: 'INTEGER', hidden: true}],
  rows(n) { return [[n]] },
})
outcome(() => db.prepare('SELECT * FROM zero(9007199254740993)').get())
""")


case('virtual-cleanup', r"""
db.exec('CREATE TABLE dest(k INTEGER PRIMARY KEY); INSERT INTO dest VALUES(1)')
let events = []
const closeError = new Error('cleanup')
const stepError = new Error('iteration')
let failNext = false
db.createModule('items', {
  columns: [{name: 'k', type: 'INTEGER'}],
  rows() {
    let i = 0
    events.push('scan')
    return {
      next() {
        events.push(++i)
        if (i === 2 && failNext) throw stepError
        return {value: [i], done: i === 4}
      },
      return() { events.push('close'); throw closeError },
    }
  },
})
const stmt = db.prepare('SELECT k FROM items')
for (const operation of [
  () => stmt.get(), () => stmt.all(), () => stmt.run(),
  () => { for (const row of stmt.iterate()) break },
  () => db.exec('INSERT INTO dest SELECT k FROM items'),
  () => db.prepare('SELECT * FROM missing'),
  () => { failNext = true; return stmt.all() },
  () => { failNext = false; stmt.iterate().next(); return stmt.all() },
  () => { stmt.iterate().next(); stmt.close() },
  () => stmt.get(),
]) {
  events = []
  try { rows([operation()]) }
  catch (error) {
    rows([error === closeError, error === stepError, error.code, error.errcode, error.message])
  }
  rows(events)
}
""")


case('virtual-protocol', r"""
const columns = [{name: 'n', type: 'ANY'}]
for (const [i, callback] of [
  () => null, () => 'abc', () => ({}), () => ({[Symbol.iterator]() { return 5 }}),
  () => ({next() { return null }, return() { throw new Error('unexpected cleanup') }}),
  () => [null, 'string', 5, {0: 'object'}, [42]], () => [{get 0() { db.close() }}],
  () => ({next() { return {done: true} }, return() { throw new Error('already exhausted') }}),
].entries()) {
  db.createModule('m' + i, { columns, rows: callback })
  outcome(() => db.prepare('SELECT rowid, n FROM m' + i).all())
}
const target = new Database(':memory:')
outcome(() => target.createModule('test', {
  get columns() { target.close(); return columns }, rows() { return [] },
}))
""")


case('callback-values', r"""
for (const [i, value] of [
  true, null, undefined, 2n ** 63n, -2n, NaN, Infinity, {}, Promise.resolve(5),
  new DataView(Uint8Array.of(1, 2, 3).buffer, 1), new Uint8Array(), new ArrayBuffer(0),
].entries()) {
  db.function('f' + i, () => value)
  db.createModule('v' + i, {
    columns: [{name: 'n', type: 'ANY'}], rows: () => [[value]],
  })
  outcome(() => db.prepare('SELECT f' + i + '() AS value').get())
  outcome(() => db.prepare('SELECT n, typeof(n) AS kind FROM v' + i).get())
}
""")


case('text-conversion', r"""
for (const [i, text] of ['a\0b', '\ud800', '\udfff', '\ud800X\udfff', '🦊', '\ud800\ud815\udcc4'].entries()) {
  db.function('s' + i, () => text)
  db.aggregate('a' + i, {start: '', step: (acc, value) => text})
  db.createModule('vt' + i, {
    columns: [{name: 'col', type: 'TEXT'}], rows: () => [[text]],
  })
  rows(db.prepare('SELECT col, ? AS p, s' + i + '() AS f, a' + i + '(1) AS a, hex(?) AS h FROM vt' + i)
    .get(text, text))
  outcome(() => db.prepare("SELECT '" + text + "' AS literal").get())
}
db.function('echo', text => text)
for (const hex of ['ff', 'c280', 'eda080', 'eda080edb080', 'c080', 'e0a0', 'f09f8e']) {
  const text = "CAST(x'" + hex + "' AS TEXT)"
  rows(db.prepare('SELECT ' + text + ' AS t, echo(' + text + ') AS value').get())
}
""")
