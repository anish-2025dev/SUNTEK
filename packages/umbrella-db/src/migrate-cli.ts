import { migrate } from '@suntek/db-migrate';
import { MIGRATIONS_DIR } from './paths.js';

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
