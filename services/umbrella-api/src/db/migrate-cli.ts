import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from '@suntek/db-migrate';

export const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../migrations',
);

const url = process.env.UMBRELLA_MIGRATE_DB_URL;
if (!url) {
  process.stderr.write('UMBRELLA_MIGRATE_DB_URL (umbrella_owner) is required\n');
  process.exit(2);
}
migrate(url, MIGRATIONS_DIR)
  .then((r) => process.stdout.write(`${JSON.stringify(r)}\n`))
  .catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
