import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Forward-only SQL migrations of __short___db (schema `__short__`). Works from src and dist. */
export const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../migrations',
);
