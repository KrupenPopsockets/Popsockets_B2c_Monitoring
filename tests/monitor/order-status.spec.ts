// Do placed orders move through payment → export → shipping on time?
import { formatOrders, olderThanMinutes } from '../../src/checks/rules.ts';
import { configuredSiteIds } from '../../src/config.ts';
import { expectNoProblems, test } from '../fixtures.ts';

for (const siteId of configuredSiteIds()) {
  test.describe(`${siteId} order status`, () => {
    test('no orders stuck in "ready for export"', { tag: '@critical' }, async ({ sites, t, runStartedAt }) => {
      const stuck = olderThanMinutes(await sites.get(siteId)!.readyForExport(), runStartedAt, t.readyForExport.maxMinutes);

      expectNoProblems(
        stuck.length ? [formatOrders(stuck, runStartedAt, t.maxOrdersInAlert)] : [],
        `${stuck.length} order(s) on ${siteId} in export status "ready" for more than ${t.readyForExport.maxMinutes} min. Check the export job:`,
      );
    });

    test('no orders with export status "failed"', { tag: '@critical' }, async ({ sites, t, runStartedAt }) => {
      const failed = await sites.get(siteId)!.exportFailed();

      expectNoProblems(
        failed.length ? [formatOrders(failed, runStartedAt, t.maxOrdersInAlert)] : [],
        `${failed.length} order(s) on ${siteId} with export status "failed" (last ${t.exportFailed.lookbackDays} days):`,
      );
    });

    test('exported orders ship on time', { tag: '@warning' }, async ({ sites, t, runStartedAt }) => {
      test.skip(!t.exportedNotShipped.enabled, 'Disabled in config/thresholds.ts');
      const late = olderThanMinutes(
        await sites.get(siteId)!.exportedNotShipped(),
        runStartedAt,
        t.exportedNotShipped.maxDays * 24 * 60,
      );

      expectNoProblems(
        late.length ? [formatOrders(late, runStartedAt, t.maxOrdersInAlert)] : [],
        `${late.length} exported order(s) on ${siteId} not shipped after ${t.exportedNotShipped.maxDays} days:`,
      );
    });
  });
}
