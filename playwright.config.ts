import { defineConfig } from '@playwright/test';

// The scheduler sets MONITOR_SCHEDULED=1: skip the per-check console listing (it would print
// every failure's stack trace every 5 minutes). Alerts and a summary line still print.
const scheduled = process.env.MONITOR_SCHEDULED === '1';

export default defineConfig({
  testDir: './tests',
  // Run checks one at a time in one worker, so each order set is fetched from SCAPI once per run.
  workers: 1,
  fullyParallel: false,
  // A check retries once before it alerts, to ride out a single slow or flaky API response.
  retries: 1,
  timeout: 5 * 60_000,
  outputDir: 'test-results',
  reporter: [
    ...(scheduled ? [] : [['list'] as ['list']]),
    ['json', { outputFile: 'reports/last-run.json' }],
    ['html', { outputFolder: 'reports/html', open: 'never' }],
    ['./src/alerts/alert-reporter.ts'],
  ],
  projects: [
    { name: 'unit', testDir: './tests/unit', retries: 0 },
    { name: 'scapi-health', testDir: './tests/monitor', testMatch: 'scapi-health.spec.ts' },
    {
      name: 'monitor',
      testDir: './tests/monitor',
      testIgnore: 'scapi-health.spec.ts',
      dependencies: ['scapi-health'],
    },
  ],
});
