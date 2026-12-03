import { test as base, expect } from '@playwright/test';
import { thresholds, type Thresholds } from '../config/thresholds.ts';
import { loadBaseline, type Baseline } from '../src/baseline.ts';
import { SiteData } from '../src/checks/site-data.ts';
import { loadScapiConfig } from '../src/config.ts';
import { readSnapshot, type Snapshot } from '../src/monitor/snapshot.ts';
import { ScapiOrdersClient } from '../src/scapi/client.ts';

/** The scapi-health check writes the snapshot at the start of each run; older means something broke. */
const MAX_SNAPSHOT_AGE_MS = 15 * 60_000;

interface WorkerFixtures {
  scapi: ScapiOrdersClient;
  snapshot: Snapshot;
  /** The snapshot's time: every check judges "now" as of the moment the data was fetched. */
  runStartedAt: Date;
  sites: Map<string, SiteData>;
  baseline: Baseline | null;
  t: Thresholds;
}

export const test = base.extend<{}, WorkerFixtures>({
  t: [async ({}, use) => use(thresholds), { scope: 'worker' }],
  baseline: [async ({}, use) => use(loadBaseline()), { scope: 'worker' }],
  scapi: [async ({}, use) => use(new ScapiOrdersClient(loadScapiConfig())), { scope: 'worker' }],
  snapshot: [
    async ({}, use) => {
      const snap = readSnapshot();
      if (!snap) throw new Error('No order snapshot: the scapi-health check must run first.');
      if (Date.now() - Date.parse(snap.takenAt) > MAX_SNAPSHOT_AGE_MS) {
        throw new Error(`Order snapshot is stale (taken ${snap.takenAt}): the scapi-health check must run first.`);
      }
      await use(snap);
    },
    { scope: 'worker' },
  ],
  runStartedAt: [async ({ snapshot }, use) => use(new Date(snapshot.takenAt)), { scope: 'worker' }],
  sites: [
    async ({ snapshot }, use) => {
      await use(new Map(Object.entries(snapshot.sites).map(([id, s]) => [id, new SiteData(id, s)])));
    },
    { scope: 'worker' },
  ],
});

export { expect };

/** Fails the check with a clean, alert-ready message when there are problems. */
export function expectNoProblems(problems: string[], summary: string) {
  expect(problems.length, problems.length ? `${summary}\n${problems.join('\n')}` : summary).toBe(0);
}
