#!/usr/bin/env node
// Scaffolds a new Suntek product repository from `templates/product-starter` (plan sprint-5 §7, T4).
// The template is the proven Suntek HRS bootstrap with every product-specific value replaced by a token:
//   __PRODUCT_KEY__   product key (`suntek-hrs`): audience `<key>-api`, peer issuer, cache prefixes
//   __PRODUCT_NAME__  display name (`Suntek HRS`)
//   __short__ / __SHORT__ / __Short__   short name (`hrs`): schema, roles, env prefix, package names
//   __PG_PORT__ __VALKEY_PORT__        host ports of the local stack (distinct per product)
//   __API_PORT__ __WORKER_PORT__ __STUB_PORT__ __TEST_PORT_BASE__   service ports (from --api-port)
//   __DATE__          scaffold date (UTC) for the decisions table
//
// Usage:
//   node scripts/product/scaffold.mjs <dir> --key <product-key> --name "<Display Name>" --short <short>
//        --pg-port <n> --valkey-port <n> --api-port <n>
// Then, from a clean SUNTEK checkout: build the packages and `node scripts/sdk/vendor.mjs <dir>`.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const TEMPLATE_DIR = fileURLToPath(
  new URL('../../templates/product-starter/', import.meta.url),
);

const PRETTIER_BIN = createRequire(import.meta.url).resolve('prettier/bin/prettier.cjs');

/** Product keys and short names a new product may not take (platform planes and PostgreSQL names). */
const RESERVED = new Set([
  'umbrella',
  'identity',
  'gateway',
  'suntek',
  'platform',
  'events',
  'public',
  'postgres',
  'pg',
  'default',
  'admin',
  'information_schema',
]);

/** Any token the template may contain; nothing matching this may survive a scaffold. */
export const TOKEN_PATTERN = /__(?:[A-Z][A-Z_]*[A-Z]|short|Short)__/;

const KEY = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const SHORT = /^[a-z][a-z0-9]{1,9}$/;
// Display names land in Markdown, YAML, TypeScript string literals and shell comments: letters,
// digits, spaces and a few separators only.
const NAME = /^[A-Za-z0-9][A-Za-z0-9 .()-]{1,58}[A-Za-z0-9)]$/;

function port(label, value) {
  const n = Number(value);
  if (!/^\d+$/.test(String(value)) || n < 1024 || n > 65_335) {
    throw new Error(`${label} must be an integer between 1024 and 65335`);
  }
  return n;
}

/**
 * Validates options and returns the token map. Throws with the offending option named.
 * @param {{ key?: string, name?: string, short?: string, pgPort?: string|number,
 *           valkeyPort?: string|number, apiPort?: string|number, date?: string }} o
 */
export function resolveTokens(o) {
  const key = o.key ?? '';
  if (key.length < 3 || key.length > 40 || !KEY.test(key)) {
    throw new Error('--key must be 3-40 lowercase letters, digits and single hyphens');
  }
  const short = o.short ?? '';
  if (!SHORT.test(short)) throw new Error('--short must be 2-10 lowercase letters and digits');
  for (const [label, v] of [
    ['--key', key],
    ['--short', short],
  ]) {
    if (RESERVED.has(v)) throw new Error(`${label} ${v} is reserved`);
  }
  const name = o.name ?? '';
  if (!NAME.test(name) || name.includes('__')) {
    throw new Error('--name must be 3-60 letters, digits, spaces, dots, hyphens or parentheses');
  }
  const pg = port('--pg-port', o.pgPort);
  const valkey = port('--valkey-port', o.valkeyPort);
  const api = port('--api-port', o.apiPort);
  const used = [pg, valkey, api, api + 10, api + 99];
  if (new Set(used).size !== used.length || [pg, valkey].some((p) => p >= api && p < api + 200)) {
    throw new Error('ports collide: keep --pg-port and --valkey-port outside --api-port .. +199');
  }
  const date = o.date ?? new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('date must be YYYY-MM-DD');
  return {
    __PRODUCT_KEY__: key,
    __PRODUCT_NAME__: name,
    __short__: short,
    __SHORT__: short.toUpperCase(),
    __Short__: short[0].toUpperCase() + short.slice(1),
    __PG_PORT__: String(pg),
    __VALKEY_PORT__: String(valkey),
    __API_PORT__: String(api),
    __WORKER_PORT__: String(api + 10),
    __STUB_PORT__: String(api + 99),
    __TEST_PORT_BASE__: String(api + 100),
    __DATE__: date,
  };
}

export function render(text, tokens) {
  let out = text;
  for (const [token, value] of Object.entries(tokens)) out = out.split(token).join(value);
  return out;
}

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile()) yield full;
  }
}

/**
 * Writes the rendered template into `target` (which must not exist or be empty) and returns the
 * relative paths written. Fails, writing nothing, if a token would survive in a path or a file.
 */
export function scaffold(target, options, templateDir = TEMPLATE_DIR) {
  const tokens = resolveTokens(options);
  const dest = resolve(target);
  if (existsSync(dest) && readdirSync(dest).length > 0) {
    throw new Error(`${target} exists and is not empty`);
  }
  const files = [];
  for (const src of walk(templateDir)) {
    const rel = render(relative(templateDir, src), tokens);
    const text = render(readFileSync(src, 'utf8'), tokens);
    const left = TOKEN_PATTERN.exec(rel) ?? TOKEN_PATTERN.exec(text);
    if (left) throw new Error(`unknown template token ${left[0]} in ${relative(templateDir, src)}`);
    files.push({ rel, text, mode: statSync(src).mode & 0o777 });
  }
  for (const f of files) {
    const out = join(dest, f.rel);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, f.text);
    chmodSync(out, f.mode);
  }
  // Rendered values change Markdown table widths: format with the product's own Prettier config so
  // the new repository passes `format:check` from its first commit.
  execFileSync(
    process.execPath,
    [PRETTIER_BIN, '--write', '--log-level', 'warn', '--ignore-path', '.prettierignore', '.'],
    { cwd: dest, stdio: 'inherit' },
  );
  return files.map((f) => f.rel).sort();
}

function parseArgs(argv) {
  const opts = {};
  const flags = {
    '--key': 'key',
    '--name': 'name',
    '--short': 'short',
    '--pg-port': 'pgPort',
    '--valkey-port': 'valkeyPort',
    '--api-port': 'apiPort',
  };
  let target;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a in flags) {
      opts[flags[a]] = argv[i + 1];
      i += 1;
    } else if (!a.startsWith('--') && target === undefined) target = a;
    else throw new Error(`unexpected argument ${a}`);
  }
  if (!target) throw new Error('missing target directory');
  return { target, opts };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { target, opts } = parseArgs(process.argv.slice(2));
    const files = scaffold(target, opts);
    console.log(`scaffolded ${String(files.length)} files into ${resolve(target)}`);
    console.log(
      'next: build SUNTEK packages, then node scripts/sdk/vendor.mjs <dir>; pnpm install',
    );
  } catch (err) {
    console.error(`scaffold failed: ${err instanceof Error ? err.message : String(err)}`);
    console.error(
      'usage: node scripts/product/scaffold.mjs <dir> --key <key> --name "<Name>" --short <short> --pg-port <n> --valkey-port <n> --api-port <n>',
    );
    process.exit(2);
  }
}
