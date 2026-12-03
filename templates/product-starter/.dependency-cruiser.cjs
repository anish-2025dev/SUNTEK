/** Dependency boundaries (CLAUDE.md §4 "Zero Cross-Product Coupling"). */
module.exports = {
  forbidden: [
    { name: 'no-circular', severity: 'error', from: {}, to: { circular: true } },
    {
      name: 'not-to-unresolvable',
      comment: 'An import that cannot be resolved cannot be checked against the rules below.',
      severity: 'error',
      from: {},
      to: { couldNotResolve: true },
    },
    {
      name: 'apps-not-to-each-other',
      comment:
        'The API and the worker talk through the database outbox and streams, never by import.',
      severity: 'error',
      from: { path: '^apps/([^/]+)/' },
      to: { path: '^apps/([^/]+)/', pathNot: '^apps/$1/' },
    },
    {
      name: 'packages-are-leaves',
      severity: 'error',
      from: { path: '^packages/' },
      to: { path: '^apps/' },
    },
    {
      name: 'ui-is-browser-only',
      comment: 'The product UI never imports backend code or the database package.',
      severity: 'error',
      from: { path: '^packages/product-[^/]+-ui/' },
      to: { path: '^(apps/|packages/[^/]+-db/)' },
    },
    {
      name: 'no-other-products',
      comment:
        'Only the Suntek SDK (@suntek/*) and this repository may be imported; never another product.',
      severity: 'error',
      from: {},
      to: { path: 'node_modules/@suntek-(?!__short__/)' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(^|/)(dist|coverage|vendor)/' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.depcruise.json' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['@suntek/source', 'import', 'default'],
      extensions: ['.ts', '.tsx', '.js'],
    },
  },
};
