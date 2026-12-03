// Runs first. Fetches this run's orders from SCAPI once and saves the snapshot every other
// check reads. If SCAPI is unreachable, only this check alerts; the others are skipped.
import { configuredSiteIds } from '../../src/config.ts';
import { takeSnapshot, writeSnapshot } from '../../src/monitor/snapshot.ts';
import { expect, test } from '../fixtures.ts';

test('SCAPI Orders API is reachable and orders were fetched', { tag: '@critical' }, async ({ scapi, t }) => {
  const snapshot = await takeSnapshot(scapi, t, new Date());
  writeSnapshot(snapshot);
  test.info().annotations.push({ type: 'metric', description: `fetched in ${snapshot.seconds} s` });
  expect(Object.keys(snapshot.sites), 'every configured site was fetched').toEqual(configuredSiteIds());
});
