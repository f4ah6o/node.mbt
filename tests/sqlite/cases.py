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
