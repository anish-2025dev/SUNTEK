import { defineConfig } from '@playwright/test';

/** Acceptance suite against a fully booted stack (CI gate 6): API specs and browser UI specs. */
// CI installs Playwright's Chromium; a preinstalled browser can be used locally instead.
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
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
    // Browsers and clients only ever talk to the gateway; specs that probe a service directly
    // use the absolute URLs from e2e/urls.ts.
    baseURL: process.env.GATEWAY_URL ?? 'http://127.0.0.1:4300',
    trace: 'off',
    screenshot: 'only-on-failure',
    ...(executablePath ? { launchOptions: { executablePath } } : {}),
  },
});
