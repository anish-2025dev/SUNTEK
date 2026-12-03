import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { render, resolveTokens, scaffold, TEMPLATE_DIR, TOKEN_PATTERN } from './scaffold.mjs';

const ROOT = new URL('../../', import.meta.url).pathname;
const good = {
  key: 'suntek-retail',
  name: 'Suntek Retail',
  short: 'rtl',
  pgPort: '5452',
  valkeyPort: '6399',
  apiPort: '4900',
  date: '2026-12-03',
};

const dirs = [];
function tempDir() {
  const d = mkdtempSync(join(tmpdir(), 'scaffold-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function files(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name));
      else out.push(relative(dir, join(d, e.name)));
    }
  };
  walk(dir);
  return out.sort();
}

/** §3 up to the end of §8 (the shared constitution; §1, §2 and §9 are per repository). */
function constitution(md) {
  const start = md.indexOf('## 3.');
  const after8 = md.indexOf('## 8.');
  const ends = ['## 9.', '## Lessons'].map((h) => md.indexOf(h, after8)).filter((i) => i > 0);
  expect(start).toBeGreaterThan(0);
  expect(ends.length).toBeGreaterThan(0);
  return md
    .slice(start, Math.min(...ends))
    .replace(/\s*(?:---\s*)?$/, '')
    .trimEnd();
}

describe('product scaffold', () => {
  it('renders every template file with no token left and keeps executable bits', () => {
    const dir = join(tempDir(), 'out');
    const written = scaffold(dir, good);
    expect(written).toEqual(files(dir));
    expect(written.length).toBe(files(TEMPLATE_DIR).length);
    expect(written).toContain('apps/rtl-api/src/app.ts');
    expect(written).toContain('packages/product-rtl-ui/src/access-catalog.ts');
    for (const f of written) {
      const text = readFileSync(join(dir, f), 'utf8');
      expect(TOKEN_PATTERN.exec(text)?.[0], f).toBeUndefined();
    }
    for (const sh of ['scripts/ci/stack-env.sh', 'scripts/ci/e2e-boot.sh']) {
      expect(statSync(join(dir, sh)).mode & 0o111, sh).not.toBe(0);
    }
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    expect(pkg.name).toBe('suntek-retail');
    expect(pkg.scripts['db:migrate']).toBe('pnpm --filter @suntek-retail/rtl-db run db:migrate');
    const config = readFileSync(join(dir, 'apps/rtl-api/src/config.ts'), 'utf8');
    expect(config).toContain("z.literal('suntek-retail')");
    expect(config).toContain('default(4900)');
    expect(readFileSync(join(dir, 'apps/rtl-worker/src/config.ts'), 'utf8')).toContain(
      'default(4910)',
    );
    const compose = readFileSync(join(dir, 'infra/docker/compose.dev.yml'), 'utf8');
    expect(compose).toContain("'127.0.0.1:5452:5432'");
    expect(compose).toContain("'127.0.0.1:6399:6379'");
    const sql = readFileSync(join(dir, 'packages/rtl-db/migrations/0001_core.sql'), 'utf8');
    expect(sql).toContain('create schema rtl;');
    expect(sql).toContain('rtl_worker');
    expect(readFileSync(join(dir, '.env.example'), 'utf8')).toContain('RTL_API_DB_URL=');
  });

  it('refuses to write into a non-empty directory', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'keep.txt'), 'x');
    expect(() => scaffold(dir, good)).toThrow(/not empty/);
    expect(readdirSync(dir)).toEqual(['keep.txt']);
  });

  it('fails without writing anything when the template holds an unknown token', () => {
    const tpl = tempDir();
    writeFileSync(join(tpl, 'a.txt'), '__PRODUCT_KEY__');
    writeFileSync(join(tpl, 'b.txt'), 'value __UNKNOWN_THING__');
    const dir = join(tempDir(), 'out');
    expect(() => scaffold(dir, good, tpl)).toThrow(/__UNKNOWN_THING__/);
    expect(() => readdirSync(dir)).toThrow();
  });

  it.each([
    [{ key: 'Suntek' }, '--key'],
    [{ key: 'ab' }, '--key'],
    [{ key: 'bad--key' }, '--key'],
    [{ key: 'umbrella' }, 'reserved'],
    [{ short: 'public' }, 'reserved'],
    [{ short: 'r' }, '--short'],
    [{ short: 'rtl_x' }, '--short'],
    [{ short: 'thisistoolong' }, '--short'],
    [{ name: "Retail's" }, '--name'],
    [{ name: 'Retail `x`' }, '--name'],
    [{ name: 'Re__tail' }, '--name'],
    [{ name: 'R' }, '--name'],
    [{ pgPort: '80' }, '--pg-port'],
    [{ apiPort: '49x0' }, '--api-port'],
    [{ apiPort: '70000' }, '--api-port'],
    [{ pgPort: '4910' }, 'collide'],
    [{ valkeyPort: '5452' }, 'collide'],
  ])('rejects %j', (override, message) => {
    expect(() => resolveTokens({ ...good, ...override })).toThrow(message);
  });

  it('derives service ports from the API port', () => {
    const t = resolveTokens(good);
    expect([t.__WORKER_PORT__, t.__STUB_PORT__, t.__TEST_PORT_BASE__]).toEqual([
      '4910',
      '4999',
      '5000',
    ]);
    expect(render('__SHORT___X __Short__ __short__', t)).toBe('RTL_X Rtl rtl');
  });
});

describe('template content', () => {
  it('keeps the ecosystem constitution (§3–§8) identical to this repository', () => {
    const ours = readFileSync(join(ROOT, 'CLAUDE.md'), 'utf8');
    const theirs = readFileSync(join(TEMPLATE_DIR, 'CLAUDE.md'), 'utf8');
    expect(constitution(theirs)).toBe(constitution(ours));
    const lessons = (md) =>
      md
        .slice(md.indexOf('## Lessons'))
        .split('\n')
        .filter((l) => l.startsWith('- '));
    expect(lessons(theirs)).toEqual(expect.arrayContaining(lessons(ours)));
  });

  it('carries no product-specific or legacy references', () => {
    for (const f of files(TEMPLATE_DIR)) {
      let text = readFileSync(join(TEMPLATE_DIR, f), 'utf8');
      // The shared constitution names the ecosystem's products on purpose; check the rest.
      if (f === 'CLAUDE.md')
        text = text.replace(constitution(text), '').replace(/## 1\.[\s\S]*?## 2\./, '');
      expect(/\bhrs\b|suntek-hrs|payroll\.|Health-OPR|demo2/i.exec(text)?.[0], f).toBeUndefined();
    }
  });
});
