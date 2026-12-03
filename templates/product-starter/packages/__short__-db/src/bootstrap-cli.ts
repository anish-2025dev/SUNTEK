import { bootstrap__Short__Database, passwordsFromEnv } from './bootstrap.js';

const adminUrl = process.env.PG_ADMIN_URL;
const databaseName = process.env.__SHORT___DB_NAME ?? '__short___dev';
if (!adminUrl) {
  process.stderr.write('PG_ADMIN_URL is required\n');
  process.exit(2);
}
bootstrap__Short__Database({ adminUrl, databaseName, passwords: passwordsFromEnv(process.env) })
  .then(() => process.stdout.write(`bootstrapped ${databaseName}\n`))
  .catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
