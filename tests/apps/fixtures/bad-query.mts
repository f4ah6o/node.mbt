import type { Kysely } from 'kysely';
declare const queries: Kysely<{ sale: { id: number, count: number } }>;
queries.selectFrom('sale').select('title').compile();
