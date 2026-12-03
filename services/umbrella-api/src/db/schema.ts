import type { ColumnType } from 'kysely';

/** Kysely table types for umbrella_db, keyed "schema.table". Grows with each migration. */
export interface SchemaMigrationsTable {
  version: number;
  name: string;
  checksum: string;
  applied_at: ColumnType<Date, never, never>;
}

export interface Database {
  'public.schema_migrations': SchemaMigrationsTable;
}
