import { defineConfig } from '@playwright/test';

/** Acceptance suite against a fully booted stack (CI gate 6). UI suites join in Sprint 4. */
export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI
    ? [['list'], ['html', { open: 'never', outputFolder: '../playwright-report' }]]
    : 'list',
  use: {
    baseURL: process.env.UMBRELLA_API_URL ?? 'http://127.0.0.1:4100',
    trace: 'off',
  },
});
