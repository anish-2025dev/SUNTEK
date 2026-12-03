import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';

/**
 * Forward-only SQL migrations (ADR 0001). Files are `NNNN_name.sql`, applied in order, each in its own
 * transaction unless its first line is `-- migrate:no-transaction`. Checksums detect edits to applied
 * files. A session advisory lock serialises concurrent runners.
 */
export interface MigrationFile {
  version: number;
  name: string;
  sql: string;
  checksum: string;
  transactional: boolean;
}

export interface MigrateResult {
  applied: string[];
  skipped: number;
}

const FILE_RE = /^(\d{4})_([a-z0-9_]+)\.sql$/;
const LOCK_KEY = 7_315_002_026;

export async function loadMigrations(dir: string): Promise<MigrationFile[]> {
  const entries = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const files: MigrationFile[] = [];
  const seen = new Set<number>();
  for (const file of entries) {
    const m = FILE_RE.exec(file);
    if (!m?.[1] || !m[2]) throw new Error(`invalid migration file name: ${file}`);
    const version = Number(m[1]);
    if (seen.has(version)) throw new Error(`duplicate migration version ${m[1]}`);
    seen.add(version);
    const sql = await readFile(path.join(dir, file), 'utf8');
    files.push({
      version,
      name: m[2],
      sql,
      checksum: createHash('sha256').update(sql).digest('hex'),
      transactional: !sql.startsWith('-- migrate:no-transaction'),
    });
  }
  return files;
}

export async function migrate(connectionString: string, dir: string): Promise<MigrateResult> {
  const files = await loadMigrations(dir);
  const client = new pg.Client({ connectionString, application_name: 'suntek-migrate' });
  await client.connect();
  try {
    await client.query('select pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(`create table if not exists public.schema_migrations (
      version integer primary key,
      name text not null,
      checksum text not null,
      applied_at timestamptz not null default now()
    )`);
    const { rows } = await client.query<{ version: number; checksum: string }>(
      'select version, checksum from public.schema_migrations order by version',
    );
    const applied = new Map(rows.map((r) => [r.version, r.checksum]));
    for (const [version] of applied) {
      if (!files.some((f) => f.version === version)) {
        throw new Error(`applied migration ${version} is missing from ${dir}`);
      }
    }
    const result: MigrateResult = { applied: [], skipped: 0 };
    for (const file of files) {
      const prior = applied.get(file.version);
      if (prior !== undefined) {
        if (prior !== file.checksum) {
          throw new Error(`checksum mismatch for applied migration ${file.version}_${file.name}`);
        }
        result.skipped += 1;
        continue;
      }
      if (file.transactional) await client.query('begin');
      try {
        await client.query(file.sql);
        await client.query(
          'insert into public.schema_migrations (version, name, checksum) values ($1, $2, $3)',
          [file.version, file.name, file.checksum],
        );
        if (file.transactional) await client.query('commit');
      } catch (err) {
        if (file.transactional) await client.query('rollback');
        throw new Error(
          `migration ${file.version}_${file.name} failed: ${(err as Error).message}`,
          {
            cause: err,
          },
        );
      }
      result.applied.push(`${String(file.version).padStart(4, '0')}_${file.name}`);
    }
    return result;
  } finally {
    await client.query('select pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
    await client.end();
  }
}
