/** Dependency boundaries (CLAUDE.md §4 "Zero Cross-Product Coupling"). */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
    {
      name: 'not-to-unresolvable',
      comment: 'An import that cannot be resolved cannot be checked against the rules below.',
      severity: 'error',
      from: {},
      to: { couldNotResolve: true },
    },
    {
      name: 'no-cross-product-imports',
      comment: 'A product may never import another product.',
      severity: 'error',
      from: { path: '^products/([^/]+)/' },
      to: { path: '^products/([^/]+)/', pathNot: '^products/$1/' },
    },
    {
      name: 'services-not-to-products',
      severity: 'error',
      from: { path: '^services/' },
      to: { path: '^products/' },
    },
    {
      name: 'services-not-to-each-other',
      comment: 'Services talk over HTTP/streams, never by import.',
      severity: 'error',
      from: { path: '^services/([^/]+)/' },
      to: { path: '^services/([^/]+)/', pathNot: '^services/$1/' },
    },
    {
      name: 'packages-are-leaves',
      severity: 'error',
      from: { path: '^packages/' },
      to: { path: '^(apps|services|products)/' },
    },
    {
      name: 'apps-not-to-backends',
      severity: 'error',
      from: { path: '^apps/' },
      to: { path: '^(services|products)/' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(^|/)(dist|coverage)/' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.depcruise.json' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['@suntek/source', 'import', 'default'],
      extensions: ['.ts', '.tsx', '.js'],
    },
  },
};
