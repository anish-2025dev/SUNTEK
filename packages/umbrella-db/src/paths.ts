import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Forward-only SQL migrations of umbrella_db (umbrella + identity schemas). Works from src and dist. */
export const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../migrations',
);
