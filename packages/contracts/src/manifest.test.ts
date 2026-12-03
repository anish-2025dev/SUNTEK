import { describe, expect, it } from 'vitest';
import { canonicalJson, manifestEntryPath, productUiManifest } from './manifest.js';

const valid = {
  schemaVersion: 1,
  productKey: 'suntek-hrs',
  version: '1.4.0',
  displayName: 'Suntek HRS',
  basePath: '/suntek-hrs/',
  entry: 'assets/app.3f2a.js',
  integrity: `sha384-${'A'.repeat(64)}`,
  navigation: [
    { path: '', label: 'Home' },
    { path: 'employees', label: 'Employees' },
  ],
  minShellVersion: '1.0.0',
};

describe('product UI manifest', () => {
  it('accepts a well-formed manifest and builds the same-origin entry path', () => {
    const m = productUiManifest.parse(valid);
    expect(manifestEntryPath(m)).toBe('/suntek-hrs/assets/app.3f2a.js');
  });

  it.each([
    ['foreign base path', { basePath: '/healthos/' }],
    ['absolute entry', { entry: '/suntek-hrs/app.js' }],
    ['cross-origin entry', { entry: 'https://evil.test/app.js' }],
    ['protocol-relative entry', { entry: '//evil.test/app.js' }],
    ['traversal', { entry: 'assets/../../healthos/app.js' }],
    ['dot segment', { entry: './app.js' }],
    ['not a module', { entry: 'assets/app.css' }],
    ['encoded traversal', { entry: 'assets/%2e%2e/app.js' }],
    ['weak integrity', { integrity: `sha256-${'A'.repeat(43)}=` }],
    ['unsafe nav path', { navigation: [{ path: '../admin', label: 'x' }] }],
    ['absolute nav path', { navigation: [{ path: '/admin', label: 'x' }] }],
    ['no navigation', { navigation: [] }],
    ['unknown field', { script: 'alert(1)' }],
    ['schema version', { schemaVersion: 2 }],
  ])('rejects %s', (_name, patch) => {
    expect(productUiManifest.safeParse({ ...valid, ...patch }).success).toBe(false);
  });

  it('canonical JSON ignores key order and whitespace', () => {
    const a = canonicalJson({ b: [1, { y: 2, x: 1 }], a: 'z' });
    const b = canonicalJson(JSON.parse('{ "a": "z",  "b": [1, {"x":1,"y":2}] }'));
    expect(a).toBe(b);
    expect(a).toBe('{"a":"z","b":[1,{"x":1,"y":2}]}');
  });
});
