import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from '@suntek/contracts';
import { __SHORT___ACCESS_CATALOG } from '../src/access-catalog.js';

/** Writes the canonical access catalog an operator uploads to Umbrella. */
const out = path.resolve(import.meta.dirname, '../dist/access-catalog.json');
await mkdir(path.dirname(out), { recursive: true });
await writeFile(out, `${canonicalJson(__SHORT___ACCESS_CATALOG)}\n`);
process.stdout.write(`wrote ${out}\n`);
