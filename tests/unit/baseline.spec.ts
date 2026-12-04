// Offline tests for the self-updating baseline: hour counts in, usual orders per weekday-hour out.
import { expect, test } from '@playwright/test';
import { thresholds } from '../../config/thresholds.ts';
import { expectedOrders, learnHourly, withLearned, type Baseline, type HourCount } from '../../src/baseline.ts';
import { countByHour, mergeCounts } from '../../src/monitor/order-counts.ts';
import type { Order } from '../../src/scapi/types.ts';

const HOUR = 3_600_000;
const NOW = new Date('2026-12-21T18:30:00Z'); // Monday
const cfg = { ...thresholds.learnedBaseline, excludeDays: ['2026-12-07'] };
const t = { ...thresholds, learnedBaseline: cfg };

const at = (iso: string, createdBy = 'storefront'): Order => ({ orderNo: iso, createdBy, creationDate: iso });
const flat = (n: number) => Array.from({ length: 7 }, () => Array<number>(24).fill(n));

/** Monday 17:00 UTC counts, one per week. */
function mondays(flows: Record<string, number>): Record<string, HourCount> {
  return Object.fromEntries(Object.entries(flows).map(([day, n]) => [`${day}T17`, { flow: n, all: n + 5 }]));
}

test.describe('hour counts', () => {
  test('counts storefront and all orders per whole hour inside the range', () => {
    const orders = [at('2026-12-21T15:10:00Z'), at('2026-12-21T15:50:00Z'), at('2026-12-21T16:20:00Z', 'tiktokorders@popsockets.com'), at('2026-12-21T17:59:00Z')];
    const from = Date.parse('2026-12-21T15:30:00Z'); // 15:00 is only half covered: left out
    const to = Date.parse('2026-12-21T18:20:00Z'); // 18:00 has not ended: left out
    expect(countByHour(orders, from, to, t)).toEqual({
      '2026-12-21T16': { flow: 0, all: 1 },
      '2026-12-21T17': { flow: 1, all: 1 },
    });
  });

  test('merging keeps the larger count and drops hours past keepDays', () => {
    const stored = { '2026-11-01T10': { flow: 3, all: 3 }, '2026-12-21T16': { flow: 4, all: 6 } };
    const fresh = { '2026-12-21T16': { flow: 5, all: 5 }, '2026-12-21T17': { flow: 2, all: 2 } };
    expect(mergeCounts(stored, fresh, NOW, 35)).toEqual({
      '2026-12-21T16': { flow: 5, all: 6 },
      '2026-12-21T17': { flow: 2, all: 2 },
    });
  });
});

test.describe('learned baseline', () => {
  test('usual is the median of the same weekday-hour, so one outlier week does not move it', () => {
    const counts = mondays({ '2026-11-30': 300, '2026-12-14': 40, '2026-12-21': 50, '2026-11-23': 999, '2026-12-07': 0 });
    // 11-23 is older than 4 weeks; 12-07 is excluded; 11-30 (300) is the outlier among 300, 40, 50.
    expect(learnHourly(counts, 'flow', NOW, cfg)[1]![17]).toBe(50);
    expect(learnHourly(counts, 'all', NOW, cfg)[1]![17]).toBe(55);
  });

  test('an hour still in progress is not used', () => {
    const counts = mondays({ '2026-12-14': 40, '2026-12-21': 50 });
    const early = new Date('2026-12-21T17:30:00Z');
    expect(learnHourly(counts, 'flow', early, cfg)[1]![17]).toBeNull(); // only one past sample
  });

  test('hours with too few samples fall back to discovery', () => {
    const statik: Baseline = {
      generatedAt: '2026-11-30T08:52:48Z',
      days: 14,
      sites: { AMER: { ordersPerHour: flat(80), allOrdersPerHour: flat(90), paymentMethodShare: { PayPal: 0.1 }, failedShare: 0 } },
    };
    const b = withLearned(statik, { AMER: mondays({ '2026-12-14': 40, '2026-12-21': 50 }) }, NOW, t)!;
    const site = b.sites.AMER!;
    expect(site.ordersPerHour[1]![17]).toBe(45); // learned
    expect(site.ordersPerHour[1]![16]).toBe(80); // discovery
    expect(site.allOrdersPerHour![1]![17]).toBe(50);
    expect(site.paymentMethodShare).toEqual({ PayPal: 0.1 });
    expect(site.learnedHours).toBe(1);
    expect(b.learned).toEqual({ weeks: 4, asOf: NOW.toISOString() });
  });

  test('works without a discovery baseline', () => {
    const b = withLearned(null, { AMER: mondays({ '2026-12-14': 40, '2026-12-21': 50 }) }, NOW, t)!;
    expect(b.sites.AMER!.ordersPerHour[1]![17]).toBe(45);
    expect(b.sites.AMER!.ordersPerHour[1]![16]).toBe(0);
  });

  test('nothing to learn from and no discovery: no baseline', () => {
    expect(withLearned(null, {}, NOW, t)).toBeNull();
  });
});

test.describe('expected orders', () => {
  test('counts a partial last step exactly', () => {
    const site = { ordersPerHour: flat(60), paymentMethodShare: {}, failedShare: 0 };
    expect(expectedOrders(site, NOW, 12)).toBeCloseTo(12);
    expect(expectedOrders(site, NOW, 30)).toBeCloseTo(30);
  });

  test('follows the rate of each hour it spans', () => {
    const perHour = flat(0);
    perHour[1]![17] = 60;
    perHour[1]![18] = 120;
    const site = { ordersPerHour: perHour, paymentMethodShare: {}, failedShare: 0 };
    expect(expectedOrders(site, new Date(Date.parse('2026-12-21T18:00:00Z') + 0.25 * HOUR), 30)).toBeCloseTo(15 + 30);
  });
});
