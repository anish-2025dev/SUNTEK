import { bootstrapUmbrellaDatabase, passwordsFromEnv } from './bootstrap.js';

const adminUrl = process.env.PG_ADMIN_URL;
const databaseName = process.env.UMBRELLA_DB_NAME ?? 'umbrella_dev';
if (!adminUrl) {
  process.stderr.write('PG_ADMIN_URL is required\n');
  process.exit(2);
}
bootstrapUmbrellaDatabase({ adminUrl, databaseName, passwords: passwordsFromEnv(process.env) })
  .then(() => process.stdout.write(`bootstrapped ${databaseName}\n`))
  .catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
