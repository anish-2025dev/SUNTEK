#!/usr/bin/env node
// Verifies the vendored Suntek SDK before anything installs it:
// - every tarball listed in SHA256SUMS matches its checksum;
// - no unlisted tarball exists and no listed one is missing;
// - every `@suntek/*` pnpm override points at a listed tarball.
// Plain Node (no shell tools) so it runs the same on a developer machine, in CI and in image builds.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const dir = join(root, 'vendor', 'suntek-sdk');
const fail = (msg) => {
  console.error(`vendored SDK verification failed: ${msg}`);
  process.exit(1);
};

const listed = new Map();
for (const line of readFileSync(join(dir, 'SHA256SUMS'), 'utf8').split('\n')) {
  if (!line.trim()) continue;
  const m = /^([0-9a-f]{64}) {2}([A-Za-z0-9._-]+\.tgz)$/.exec(line);
  if (!m) fail(`malformed SHA256SUMS line: ${line}`);
  listed.set(m[2], m[1]);
}
if (listed.size === 0) fail('SHA256SUMS lists no packages');

const present = readdirSync(dir).filter((f) => f.endsWith('.tgz'));
for (const f of present) if (!listed.has(f)) fail(`unlisted tarball ${f}`);
for (const [file, sum] of listed) {
  let bytes;
  try {
    bytes = readFileSync(join(dir, file));
  } catch {
    fail(`missing tarball ${file}`);
  }
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== sum) fail(`checksum mismatch for ${file}`);
}

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const overrides = pkg.pnpm?.overrides ?? {};
for (const [name, spec] of Object.entries(overrides)) {
  if (!name.startsWith('@suntek/')) continue;
  const m = /^file:\.\/vendor\/suntek-sdk\/(.+\.tgz)$/.exec(spec);
  if (!m || !listed.has(m[1])) fail(`override ${name} -> ${spec} is not a verified tarball`);
}

const source = readFileSync(join(dir, 'SOURCE'), 'utf8');
const commit = /^commit: ([0-9a-f]{40})$/m.exec(source)?.[1];
if (!commit) fail('SOURCE has no commit');
if (!/^clean: true$/m.test(source)) fail('SDK was vendored from a dirty SUNTEK tree');
console.log(`vendored SDK verified: ${listed.size} packages from SUNTEK ${commit.slice(0, 12)}`);
