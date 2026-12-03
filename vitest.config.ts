import { defineConfig } from 'vitest/config';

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
            '{packages,services,products}/*/src/**/*.test.ts',
            '{packages,services,products}/*/tests/unit/**/*.test.ts',
          ],
          environment: 'node',
        },
      },
      {
        resolve: { conditions },
        ssr: { resolve: { conditions } },
        test: {
          name: 'integration',
          include: ['{packages,services,products}/*/tests/integration/**/*.test.ts'],
          environment: 'node',
          testTimeout: 30_000,
          hookTimeout: 60_000,
          fileParallelism: false,
        },
      },
    ],
  },
});
