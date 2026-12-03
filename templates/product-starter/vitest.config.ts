import { defineConfig } from 'vitest/config';

// `@suntek/source` resolves this repository's own packages to their TypeScript sources; the vendored
// SDK tarballs carry built output only.
const conditions = ['@suntek/source'];

export default defineConfig({
  resolve: { conditions },
  ssr: { resolve: { conditions } },
  test: {
    projects: [
      {
        resolve: { conditions },
        ssr: { resolve: { conditions } },
        test: {
          name: 'unit',
          include: [
            '{apps,packages}/*/src/**/*.test.{ts,tsx}',
            '{apps,packages}/*/tests/unit/**/*.test.ts',
          ],
          environment: 'node',
        },
      },
      {
        resolve: { conditions },
        ssr: { resolve: { conditions } },
        test: {
          name: 'integration',
          include: ['{apps,packages}/*/tests/integration/**/*.test.ts'],
          environment: 'node',
          testTimeout: 30_000,
          hookTimeout: 60_000,
          fileParallelism: false,
        },
      },
    ],
  },
});
