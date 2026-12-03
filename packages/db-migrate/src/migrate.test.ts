import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadMigrations } from './migrate.js';

async function dirWith(files: Record<string, string>) {
  const dir = await mkdtemp(path.join(tmpdir(), 'mig-'));
  for (const [n, c] of Object.entries(files)) await writeFile(path.join(dir, n), c);
  return dir;
}

describe('loadMigrations', () => {
  it('orders files and detects no-transaction files', async () => {
    const dir = await dirWith({
      '0002_b.sql': '-- migrate:no-transaction\ncreate index concurrently x on t(a);',
      '0001_a.sql': 'create table t(a int);',
    });
    const files = await loadMigrations(dir);
    expect(files.map((f) => f.version)).toEqual([1, 2]);
    expect(files.map((f) => f.transactional)).toEqual([true, false]);
    expect(files[0]?.checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects bad names and duplicate versions', async () => {
    await expect(loadMigrations(await dirWith({ 'init.sql': '' }))).rejects.toThrow(/invalid/);
    await expect(
      loadMigrations(await dirWith({ '0001_a.sql': '', '0001_b.sql': '' })),
    ).rejects.toThrow(/duplicate/);
  });
});
