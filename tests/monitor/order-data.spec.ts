// Does every recently placed order carry the data its integrations should have written?
import { findDataProblems, inLastMinutes, isPlaced, olderThanMinutes } from '../../src/checks/rules.ts';
import { configuredSiteIds } from '../../src/config.ts';
import { expectNoProblems, test } from '../fixtures.ts';

for (const siteId of configuredSiteIds()) {
  test(`${siteId} order data: every recent placed order has complete data`, { tag: '@warning' }, async ({ sites, t, runStartedAt }) => {
    const { windowMinutes, graceMinutes } = t.dataCompleteness;
    const recent = await sites.get(siteId)!.recent();
    const candidates = olderThanMinutes(inLastMinutes(recent, runStartedAt, windowMinutes), runStartedAt, graceMinutes).filter(
      (o) => isPlaced(o, t),
    );

    const problems = candidates
      .map((o) => ({ orderNo: o.orderNo, issues: findDataProblems(o, t) }))
      .filter((r) => r.issues.length > 0);
    const lines = problems.slice(0, t.maxOrdersInAlert).map((r) => `- ${r.orderNo}: ${r.issues.join('; ')}`);
    if (problems.length > t.maxOrdersInAlert) lines.push(`- …and ${problems.length - t.maxOrdersInAlert} more`);

    expectNoProblems(
      lines,
      `${problems.length} of ${candidates.length} placed order(s) on ${siteId} from the last ${windowMinutes} min have missing data:`,
    );
  });
}
