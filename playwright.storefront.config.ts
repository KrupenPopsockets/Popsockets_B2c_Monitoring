// Storefront journeys (tests/storefront): a real browser on the live shop.
// Run by scripts/storefront-scheduler.ts every 15 minutes; by hand:
//   npx playwright test --config=playwright.storefront.config.ts
import { defineConfig, devices } from '@playwright/test';
import { STOREFRONT } from './config/storefront.ts';

const chrome = devices['Desktop Chrome'];

export default defineConfig({
  testDir: './tests/storefront',
  outputDir: 'reports/storefront/results',
  // One journey at a time: lighter on the shop, and the timings stay comparable run to run.
  workers: 1,
  fullyParallel: false,
  forbidOnly: true,
  // One retry, so a single slow page does not count as a failure (the dashboard shows it as "flaky").
  retries: 1,
  timeout: 4 * 60_000, // worst case: 3 categories × 3 products skipped before one can be added
  expect: { timeout: 30_000 },
  reporter: [['list']],
  use: {
    ...chrome,
    // The browser says who it is, so the team can find it in logs and allow it in the WAF.
    userAgent: `${chrome.userAgent} ${STOREFRONT.userAgentTag}`,
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    actionTimeout: 45_000,
    navigationTimeout: 60_000,
  },
});
