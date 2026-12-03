// Are orders coming in, and through every payment method?
// Note: SCAPI order search only returns placed orders (never status created/failed),
// so payment declines and abandoned checkouts can't be seen from here.
import { findMissingPaymentMethods, judgeOrderFlow } from '../../src/checks/rules.ts';
import { configuredSiteIds } from '../../src/config.ts';
import { expect, expectNoProblems, test } from '../fixtures.ts';

const pct = (n: number) => `${Math.round(n * 100)}%`;

for (const siteId of configuredSiteIds()) {
  test.describe(`${siteId} order flow`, () => {
    test('orders are arriving', { tag: '@critical' }, async ({ sites, baseline, t, runStartedAt }) => {
      const recent = await sites.get(siteId)!.recent();
      const verdict = judgeOrderFlow(recent, baseline?.sites[siteId], runStartedAt, t);
      test.info().annotations.push({ type: 'metric', description: JSON.stringify(verdict) });
      test.skip(verdict.kind === 'no-baseline', 'No baseline yet: run `npm run discover`');

      expect(
        verdict.kind,
        `No storefront orders on ${siteId} in the last ${t.orderFlow.windowMinutes} min; about ${'expected' in verdict ? verdict.expected.toFixed(1) : '?'} expected for this weekday and hour`,
      ).not.toBe('zero');
    });

    test('order volume is not abnormally low', { tag: '@warning' }, async ({ sites, baseline, t, runStartedAt }) => {
      const recent = await sites.get(siteId)!.recent();
      const verdict = judgeOrderFlow(recent, baseline?.sites[siteId], runStartedAt, t);
      test.skip(verdict.kind === 'no-baseline', 'No baseline yet: run `npm run discover`');

      expect(
        verdict.kind,
        `Only ${verdict.actual} storefront orders on ${siteId} in the last ${t.orderFlow.windowMinutes} min; about ${'expected' in verdict ? verdict.expected.toFixed(1) : '?'} expected`,
      ).not.toBe('low');
    });

    test('every usual payment method is taking orders', { tag: '@critical' }, async ({ sites, baseline, t, runStartedAt }) => {
      const site = baseline?.sites[siteId];
      test.skip(!site, 'No baseline yet: run `npm run discover`');
      const missing = findMissingPaymentMethods(await sites.get(siteId)!.recent(), site!, runStartedAt, t);

      expectNoProblems(
        missing.map(
          (m) => `- ${m.paymentMethodId}: 0 orders (normally ${pct(m.baselineShare)} of orders, about ${m.expected.toFixed(1)} expected)`,
        ),
        `Payment method(s) with no orders on ${siteId} in the last ${t.paymentMix.windowMinutes} min:`,
      );
    });
  });
}
