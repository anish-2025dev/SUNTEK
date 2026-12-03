import { defineConfig } from '@playwright/test';

/** __SHORT__ plane acceptance suite against the running images (scripts/ci/e2e-boot.sh). */
export default defineConfig({
  testDir: '.',
  timeout: 60_000,
  workers: 1,
  retries: 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: { baseURL: 'http://127.0.0.1:__API_PORT__', trace: 'off' },
});
