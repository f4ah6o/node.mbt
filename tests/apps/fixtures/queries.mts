import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  Kysely, DummyDriver, SqliteAdapter, SqliteQueryCompiler, SqliteIntrospector,
  type CompiledQuery,
} from 'kysely';

type Ledger = {
  sale: { id: number, team: string, count: number },
  team: { id: string, title: string },
};

// Compile typed statements with Kysely's documented query-builder-only
// dialect. Execute the generated SQL and bound parameters with node:sqlite.
const queries = new Kysely<Ledger>({
  dialect: {
    createAdapter: () => new SqliteAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: db => new SqliteIntrospector(db),
    createQueryCompiler: () => new SqliteQueryCompiler(),
  },
});
const db = new DatabaseSync(':memory:');
function prepare({ sql, parameters }: CompiledQuery) {
  console.log(sql, JSON.stringify(parameters));
  return { statement: db.prepare(sql), values: parameters as readonly SQLInputValue[] };
}
function run(query: CompiledQuery) {
  const { statement, values } = prepare(query);
  statement.run(...values);
}
try {
  run(queries.schema.createTable('team')
    .addColumn('id', 'text', c => c.primaryKey())
    .addColumn('title', 'text', c => c.notNull()).compile());
  run(queries.schema.createTable('sale')
    .addColumn('id', 'integer', c => c.primaryKey())
    .addColumn('team', 'text', c => c.notNull().references('team.id'))
    .addColumn('count', 'integer', c => c.notNull()).compile());
  db.exec('BEGIN');
  run(queries.insertInto('team').values([
    { id: 'a', title: '東京' }, { id: 'b', title: '大阪' },
  ]).compile());
  run(queries.insertInto('sale').values([
    { id: 1, team: 'a', count: 20 }, { id: 2, team: 'a', count: 22 }, { id: 3, team: 'b', count: 9 },
  ]).compile());
  db.exec('COMMIT');
  db.exec('BEGIN');
  try {
    run(queries.updateTable('sale').set({ count: 0 }).where('team', '=', 'a').compile());
    run(queries.insertInto('sale').values({ id: 1, team: 'a', count: 99 }).compile());
    throw new Error('duplicate primary key was accepted');
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ERR_SQLITE_ERROR') throw error;
    console.log('rollback', db.isTransaction, error.code);
    db.exec('ROLLBACK');
  }
  const totals = queries.selectFrom('sale').innerJoin('team', 'team.id', 'sale.team')
    .select(['team.title', queries.fn.sum<number>('sale.count').as('total')])
    .where('sale.count', '>', 0).groupBy('team.title').orderBy('total', 'desc').compile();
  const { statement, values } = prepare(totals);
  console.log('rows', JSON.stringify([...statement.iterate(...values)]));
} finally {
  db.close();
  await queries.destroy();
}
