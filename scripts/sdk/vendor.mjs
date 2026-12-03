#!/usr/bin/env node
// Vendors the packed SDK into a product repository (plan sprint-5 A1) until the owner publishes it
// to GitHub Packages. Runs pack.mjs (build the packages first), then writes into
// `<product>/vendor/suntek-sdk/`:
//   *.tgz          the exact tarballs pack.mjs produced (npm pack output is byte-reproducible)
//   SHA256SUMS     `sha256sum -c` format, sorted — product CI verifies it before installing
//   SOURCE         repository, commit and whether the tree was clean
//   overrides.json pnpm overrides (and direct dependency specs) mapping `@suntek/<name>` to its tarball
// and replaces the `@suntek/*` entries of `pnpm.overrides` in the product's root package.json.
//
// Usage: node scripts/sdk/vendor.mjs <product-repo-dir> [--allow-dirty]
// A product switches to the registry by deleting the overrides and the vendor directory.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

const root = new URL('../../', import.meta.url).pathname;
const args = process.argv.slice(2);
const target = args.find((a) => !a.startsWith('--'));
if (!target) {
  console.error('usage: node scripts/sdk/vendor.mjs <product-repo-dir> [--allow-dirty]');
  process.exit(2);
}
if (!existsSync(join(resolve(target), 'package.json'))) {
  console.error(`${target} has no package.json: scaffold the product first`);
  process.exit(2);
}
const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
const commit = git('rev-parse', 'HEAD');
const dirty = git('status', '--porcelain', '--', 'packages', 'scripts/sdk').length > 0;
if (dirty && !args.includes('--allow-dirty')) {
  console.error(
    'packages/ has uncommitted changes: commit first (or pass --allow-dirty for local trials)',
  );
  process.exit(1);
}

execFileSync('node', [join(root, 'scripts/sdk/pack.mjs')], { cwd: root, stdio: 'inherit' });
const packed = join(root, '.sdk-dist');
const dest = join(resolve(target), 'vendor', 'suntek-sdk');
rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });

const tarballs = readdirSync(packed)
  .filter((f) => f.endsWith('.tgz'))
  .sort();
const sums = [];
const overrides = {};
for (const file of tarballs) {
  copyFileSync(join(packed, file), join(dest, file));
  const sha = createHash('sha256')
    .update(readFileSync(join(dest, file)))
    .digest('hex');
  sums.push(`${sha}  ${file}`);
  // anish-2025dev-suntek-contracts-0.1.0.tgz -> @suntek/contracts (the name every SDK package and
  // product imports; inside the tarballs it is an npm alias that the override replaces).
  const m = /^anish-2025dev-suntek-([a-z-]+?)-\d+\.\d+\.\d+\.tgz$/.exec(file);
  if (!m) throw new Error(`unexpected tarball name ${file}`);
  overrides[`@suntek/${m[1]}`] = `file:./vendor/suntek-sdk/${file}`;
}
writeFileSync(join(dest, 'SHA256SUMS'), `${sums.join('\n')}\n`);
writeFileSync(
  join(dest, 'SOURCE'),
  `repository: anish-2025dev/SUNTEK\ncommit: ${commit}\nclean: ${String(!dirty)}\n`,
);
writeFileSync(join(dest, 'overrides.json'), `${JSON.stringify(overrides, null, 2)}\n`);

// Sync the product's root package.json: replace every `@suntek/*` override, keep the others.
const pkgPath = join(resolve(target), 'package.json');
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
const kept = Object.fromEntries(
  Object.entries(pkg.pnpm?.overrides ?? {}).filter(([name]) => !name.startsWith('@suntek/')),
);
pkg.pnpm = { ...pkg.pnpm, overrides: { ...kept, ...overrides } };
writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
console.log(
  `vendored ${String(tarballs.length)} packages from ${commit.slice(0, 12)} into ${dest}`,
);
