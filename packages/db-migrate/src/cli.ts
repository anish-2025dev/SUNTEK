#!/usr/bin/env node
import { migrate } from './migrate.js';

const [dir, envName = 'DATABASE_URL'] = process.argv.slice(2);
const url = process.env[envName];
if (!dir || !url) {
  process.stderr.write('usage: suntek-migrate <migrations-dir> [CONNECTION_ENV_VAR]\n');
  process.exit(2);
}
migrate(url, dir)
  .then((r) => {
    process.stdout.write(`${JSON.stringify({ applied: r.applied, skipped: r.skipped })}\n`);
  })
  .catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
