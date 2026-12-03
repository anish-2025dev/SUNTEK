#!/usr/bin/env node
// Packs the public SDK packages for GitHub Packages (plan S1, decision A3).
//
// GitHub Packages requires the npm scope to equal the repository owner, so `@suntek/<name>` is
// published as `@anish-2025dev/suntek-<name>`. Internal dependencies become npm aliases
// (`"@suntek/contracts": "npm:@anish-2025dev/suntek-contracts@^x.y.z"`), so consumers keep
// importing `@suntek/*`. The source-only export condition is stripped.
//
// Usage: node scripts/sdk/pack.mjs [--publish]
//   default: build-output checks + `npm pack --dry-run` (PR gate); --publish: `npm publish`.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';

const OWNER = 'anish-2025dev';
const REGISTRY = 'https://npm.pkg.github.com';
const SDK = [
  'contracts',
  'key-signer',
  'service-assertion',
  'auth-client',
  'entitlement-guard',
  'access-context',
  'http-kit',
  'redis-kit',
  'crypto-kit',
  'tenant-db',
  'db-migrate',
  'worker-kit',
];
const root = new URL('../../', import.meta.url).pathname;
const out = join(root, '.sdk-dist');
const publish = process.argv.includes('--publish');
const publicName = (name) => `@${OWNER}/suntek-${name}`;

const manifests = new Map(
  SDK.map((name) => [
    name,
    JSON.parse(readFileSync(join(root, 'packages', name, 'package.json'), 'utf8')),
  ]),
);

function rewriteExports(exp) {
  if (typeof exp === 'string') return exp;
  const result = {};
  for (const [k, v] of Object.entries(exp)) {
    if (k === '@suntek/source') continue;
    result[k] = rewriteExports(v);
  }
  return result;
}

function exportTargets(exp, acc = []) {
  if (typeof exp === 'string') acc.push(exp);
  else for (const v of Object.values(exp)) exportTargets(v, acc);
  return acc;
}

function copyDist(src, dest) {
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const from = join(src, entry.name);
    const to = join(dest, entry.name);
    if (entry.isDirectory()) {
      mkdirSync(to, { recursive: true });
      copyDist(from, to);
    } else if (!/\.test\.(js|d\.ts|js\.map|d\.ts\.map)$/.test(entry.name)) {
      cpSync(from, to);
    }
  }
}

rmSync(out, { recursive: true, force: true });
const summary = [];
for (const name of SDK) {
  const pkg = manifests.get(name);
  const dir = join(out, name);
  const dist = join(root, 'packages', name, 'dist');
  if (!existsSync(dist)) throw new Error(`${name}: dist missing (run the package build first)`);
  mkdirSync(join(dir, 'dist'), { recursive: true });
  copyDist(dist, join(dir, 'dist'));

  const dependencies = {};
  for (const [dep, range] of Object.entries(pkg.dependencies ?? {})) {
    if (dep.startsWith('@suntek/')) {
      const target = dep.slice('@suntek/'.length);
      if (!manifests.has(target)) throw new Error(`${name}: depends on non-SDK package ${dep}`);
      dependencies[dep] = `npm:${publicName(target)}@^${manifests.get(target).version}`;
    } else {
      dependencies[dep] = range;
    }
  }
  const exportsMap = rewriteExports(pkg.exports);
  for (const target of exportTargets(exportsMap)) {
    if (!existsSync(join(dir, target))) throw new Error(`${name}: export target ${target} missing`);
  }
  const published = {
    name: publicName(name),
    version: pkg.version,
    description: `Suntek SDK: ${name}`,
    type: 'module',
    license: 'UNLICENSED',
    exports: exportsMap,
    files: ['dist'],
    engines: { node: '>=22' },
    dependencies,
    repository: {
      type: 'git',
      url: `git+https://github.com/${OWNER}/SUNTEK.git`,
      directory: `packages/${name}`,
    },
    publishConfig: { registry: REGISTRY },
  };
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(published, null, 2)}\n`);

  const packed = JSON.parse(
    execFileSync('npm', ['pack', '--json', '--pack-destination', out], {
      cwd: dir,
      encoding: 'utf8',
    }),
  )[0];
  const files = packed.files.map((f) => f.path);
  const forbidden = files.filter((f) => /(^src\/|\.test\.|\.env|\.pem$|\.key$)/.test(f));
  if (forbidden.length > 0)
    throw new Error(`${name}: forbidden files in tarball: ${forbidden.join(', ')}`);
  const tarball = join(out, packed.filename);
  const sha256 = createHash('sha256').update(readFileSync(tarball)).digest('hex');
  summary.push({ name: published.name, version: published.version, files: files.length, sha256 });

  if (publish) {
    execFileSync('npm', ['publish', relative(dir, tarball)], { cwd: dir, stdio: 'inherit' });
  }
}
for (const s of summary) {
  console.log(`${s.name}@${s.version}  files=${String(s.files)}  sha256=${s.sha256}`);
}
console.log(publish ? 'published' : 'dry run ok (nothing published)');
