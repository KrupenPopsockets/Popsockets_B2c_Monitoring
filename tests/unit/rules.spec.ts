// Offline tests for the check logic. No SCAPI calls. Run: npm run test:unit
import { expect, test } from '@playwright/test';
import { thresholds } from '../../config/thresholds.ts';
import type { SiteBaseline } from '../../src/baseline.ts';
import { cleanErrorMessage } from '../../src/alerts/alert-reporter.ts';
import { reconcile, type CheckOutcome } from '../../src/alerts/state.ts';
import { findDataProblems, findMissingPaymentMethods, judgeOrderFlow, judgeOrderSilence } from '../../src/checks/rules.ts';
import { computeSiteMetrics } from '../../src/monitor/metrics.ts';
import type { Order } from '../../src/scapi/types.ts';

const NOW = new Date('2026-11-30T18:00:00Z'); // Monday 18:00 UTC
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();

function order(overrides: Partial<Order> = {}, ageMin = 20): Order {
  return {
    orderNo: `PSA${Math.floor(Math.random() * 1e7)}`,
    status: 'new',
    createdBy: 'storefront',
    exportStatus: 'ready',
    paymentStatus: 'paid',
    shippingStatus: 'not_shipped',
    creationDate: minutesAgo(ageMin),
    orderTotal: 24.99,
    customerInfo: { email: 'x@example.com' },
    billingAddress: { address1: '1 Main St', countryCode: 'US', postalCode: '80301' },
    productItems: [{ productId: '809784', quantity: 1 }],
    paymentInstruments: [{ paymentMethodId: 'AdyenComponent', paymentTransaction: { transactionId: 'PSP123' } }],
    shipments: [
      { shipmentId: 'me', shippingAddress: { address1: '1 Main St', countryCode: 'US', postalCode: '80301' }, shippingMethod: { id: 'GC_Parcel' } },
    ],
    ...overrides,
  };
}

function flatBaseline(perHour: number, share: Record<string, number>): SiteBaseline {
  return { ordersPerHour: Array.from({ length: 7 }, () => Array(24).fill(perHour)), paymentMethodShare: share, failedShare: 0.02 };
}

test.describe('order flow', () => {
  test('zero orders when ~10 expected is "zero"', () => {
    expect(judgeOrderFlow([], flatBaseline(20, {}), NOW, thresholds).kind).toBe('zero');
  });

  test('quiet hours are not judged', () => {
    expect(judgeOrderFlow([], flatBaseline(2, {}), NOW, thresholds).kind).toBe('too-quiet-to-judge');
  });

  test('low volume is flagged', () => {
    const recent = [order({}, 5), order({}, 10)];
    expect(judgeOrderFlow(recent, flatBaseline(60, {}), NOW, thresholds).kind).toBe('low'); // 30 expected, 2 seen
  });

  test('normal volume is ok and old orders do not count', () => {
    const recent = [...Array.from({ length: 9 }, (_, i) => order({}, i * 3)), order({}, 90)];
    const v = judgeOrderFlow(recent, flatBaseline(20, {}), NOW, thresholds);
    expect(v).toMatchObject({ kind: 'ok', actual: 9 });
  });

  test('no baseline is reported as such', () => {
    expect(judgeOrderFlow([], undefined, NOW, thresholds).kind).toBe('no-baseline');
  });

  test('imported TikTok orders do not count as storefront orders', () => {
    const tiktok = Array.from({ length: 20 }, (_, i) => order({ createdBy: 'tiktokorders@popsockets.com' }, i));
    expect(judgeOrderFlow(tiktok, flatBaseline(20, {}), NOW, thresholds)).toMatchObject({ kind: 'zero', actual: 0 });
  });
});

test.describe('order silence', () => {
  // 1 in 10,000 → alert once about 9.2 orders were expected during the silence.
  test('a short gap at a busy hour is fine', () => {
    const v = judgeOrderSilence([order({}, 4)], flatBaseline(60, {}), NOW, thresholds);
    expect(v).toMatchObject({ kind: 'ok', limitMinutes: 10 }); // 60/h: 9.2 expected after ~9.2 min, floor 10
    expect(v.silentMinutes).toBeCloseTo(4);
  });

  test('a silence longer than chance explains is "silent"', () => {
    const v = judgeOrderSilence([order({}, 12), order({}, 40)], flatBaseline(60, {}), NOW, thresholds);
    expect(v.kind).toBe('silent');
    expect(v.expected).toBeCloseTo(12);
    expect(v.lastOrderAt).toBe(minutesAgo(12));
  });

  test('the same silence at a quiet hour is fine', () => {
    const v = judgeOrderSilence([order({}, 12)], flatBaseline(20, {}), NOW, thresholds);
    expect(v).toMatchObject({ kind: 'ok', limitMinutes: 28 }); // 20/h: 9.2 expected after 27.6 min
  });

  test('never alerts under the minimum gap, however busy', () => {
    expect(judgeOrderSilence([order({}, 9)], flatBaseline(600, {}), NOW, thresholds).kind).toBe('ok');
  });

  test('no storefront order in the whole snapshot counts as the full lookback', () => {
    const tiktok = [order({ createdBy: 'tiktokorders@popsockets.com' }, 1)];
    const v = judgeOrderSilence(tiktok, flatBaseline(20, {}), NOW, thresholds);
    expect(v).toMatchObject({ kind: 'silent', lastOrderAt: null, silentMinutes: thresholds.recentLookbackMinutes });
  });

  test('an hour too quiet to judge has no limit', () => {
    const v = judgeOrderSilence([], flatBaseline(2, {}), NOW, thresholds);
    expect(v).toMatchObject({ kind: 'ok', limitMinutes: null }); // 6 expected in 3 h < 9.2
  });

  test('no baseline is reported as such', () => {
    expect(judgeOrderSilence([order({}, 50)], undefined, NOW, thresholds).kind).toBe('no-baseline');
  });
});

test.describe('payment mix', () => {
  const base = flatBaseline(30, { AdyenComponent: 0.7, DW_APPLE_PAY: 0.2, PayPal: 0.1 });

  test('usual methods with no orders are reported', () => {
    const recent = Array.from({ length: 40 }, (_, i) => order({}, i * 2)); // all card
    // 60 expected in 120 min: Apple Pay ~12 expected → flagged; PayPal ~6 → flagged (>=5)
    const missing = findMissingPaymentMethods(recent, base, NOW, thresholds).map((m) => m.paymentMethodId);
    expect(missing).toEqual(['DW_APPLE_PAY', 'PayPal']);
  });

  test('retired methods are ignored', () => {
    const withBraintree = flatBaseline(30, { AdyenComponent: 0.8, ApplePay: 0.2 });
    expect(findMissingPaymentMethods([order({}, 5)], withBraintree, NOW, thresholds)).toEqual([]);
  });

  test('all methods present is clean', () => {
    const recent = [
      order({}, 5),
      order({ paymentInstruments: [{ paymentMethodId: 'DW_APPLE_PAY', paymentTransaction: { transactionId: 'a' } }] }, 6),
      order({ paymentInstruments: [{ paymentMethodId: 'PayPal', paymentTransaction: { transactionId: 'b' } }] }, 7),
    ];
    expect(findMissingPaymentMethods(recent, base, NOW, thresholds)).toEqual([]);
  });
});

test.describe('data completeness', () => {
  // A clean card order under the real thresholds needs the Adyen/Signifyd/Vertex attributes.
  const adyenAttrs = { c_Adyen_pspReference: 'P', c_Adyen_eventCode: 'AUTHORISATION', c_SignifydCaseID: 1, c_vertex_taxation_details: 'x' };
  const base = structuredClone(thresholds);
  base.dataCompleteness.requiredByPaymentMethod = {};

  test('missing fields are named', () => {
    const o = order({
      customerInfo: {},
      orderTotal: -0.01,
      paymentInstruments: [{ paymentMethodId: 'PayPal' }],
      shipments: [{ shipmentId: 'me', shippingAddress: { countryCode: 'US' } }],
    });
    expect(findDataProblems(o, base)).toEqual([
      'no customer email',
      'order total is -0.01',
      'no payment transaction ID (PayPal)',
      'shipment me: incomplete shipping address',
      'shipment me: no shipping method',
    ]);
  });

  test('$0 orders without payment are fine; paid orders without payment are not', () => {
    expect(findDataProblems(order({ orderTotal: 0, paymentInstruments: [] }), base)).toEqual([]);
    expect(findDataProblems(order({ orderTotal: 10, paymentInstruments: [] }), base)).toEqual(['no payment instrument']);
  });

  test('TikTok orders need no transaction ID', () => {
    expect(findDataProblems(order({ paymentInstruments: [{ paymentMethodId: 'TikTok' }] }), base)).toEqual([]);
  });

  test('required attributes per payment method, using the real config', () => {
    expect(findDataProblems(order(adyenAttrs), thresholds)).toEqual([]);
    expect(findDataProblems(order({ ...adyenAttrs, c_SignifydCaseID: undefined }), thresholds)).toEqual([
      'AdyenComponent: missing c_SignifydCaseID',
    ]);
  });

  test('attributes can live on the payment instrument', () => {
    const t = structuredClone(base);
    t.dataCompleteness.requiredByPaymentMethod = { AdyenComponent: ['c_adyenPaymentMethod'] };
    const o = order();
    expect(findDataProblems(o, t)).toEqual(['AdyenComponent: missing c_adyenPaymentMethod']);
    o.paymentInstruments![0]!.c_adyenPaymentMethod = 'visa';
    expect(findDataProblems(o, t)).toEqual([]);
  });
});

test.describe('dashboard metrics', () => {
  test('counts flow, payment methods, stuck and late orders from a snapshot', () => {
    const recent = [
      order({ c_Adyen_pspReference: 'P', c_Adyen_eventCode: 'A', c_SignifydCaseID: 1, c_vertex_taxation_details: 'x' }, 20),
      order({ createdBy: 'tiktokorders@popsockets.com', paymentInstruments: [{ paymentMethodId: 'TikTok' }] }, 10),
      order({}, 40), // Adyen order missing its integration attributes
    ];
    const snap = {
      recent,
      readyForExport: [order({}, 30), order({}, 90)],
      exportFailed: [],
      exportedNotShipped: [order({}, 8 * 1440), order({}, 60)],
    };
    const base = { ...flatBaseline(20, { AdyenComponent: 0.6, TikTok: 0.1, DW_APPLE_PAY: 0.3 }), allOrdersPerHour: undefined };
    const m = computeSiteMetrics(snap, base, NOW, thresholds, { DW_APPLE_PAY: '2026-11-18T05:01:00Z' });
    expect(m.flowActual).toBe(1); // only the storefront order in the last 30 min
    expect(m.flowExpected).toBe(10);
    expect(m.methods.AdyenComponent).toMatchObject({ last2h: 2, expected2h: 24 });
    expect(m.methods.DW_APPLE_PAY).toMatchObject({ last2h: 0, lastSeen: '2026-11-18T05:01:00Z' });
    expect(m).toMatchObject({ readyForExport: 2, readyStuck: 1, exportedNotShipped: 2, lateShipments: 1, placedChecked: 2, dataProblemOrders: 1 }); // TikTok order is inside the 15-min grace period
  });
});

test.describe('alert state', () => {
  const failing: CheckOutcome = { key: 'k', title: 'T', severity: 'critical', status: 'failed', message: 'boom' };
  const passing: CheckOutcome = { key: 'k', title: 'T', severity: 'critical', status: 'passed' };

  test('alerts once, repeats after cool-down, then resolves', () => {
    let r = reconcile({}, [failing], NOW, 60);
    expect(r.notifications.map((n) => n.kind)).toEqual(['firing']);

    r = reconcile(r.state, [failing], new Date(NOW.getTime() + 30 * 60_000), 60);
    expect(r.notifications).toEqual([]);

    r = reconcile(r.state, [failing], new Date(NOW.getTime() + 61 * 60_000), 60);
    expect(r.notifications).toMatchObject([{ kind: 'firing', repeat: true }]);

    r = reconcile(r.state, [passing], new Date(NOW.getTime() + 70 * 60_000), 60);
    expect(r.notifications.map((n) => n.kind)).toEqual(['resolved']);
    expect(r.state).toEqual({});
  });

  test('a skipped check keeps its open alert', () => {
    const open = reconcile({}, [failing], NOW, 60).state;
    const r = reconcile(open, [{ ...passing, status: 'skipped' }], NOW, 60);
    expect(r.state).toEqual(open);
    expect(r.notifications).toEqual([]);
  });
});

test('error messages keep the custom text and drop matcher output', () => {
  const raw = 'Error: \u001b[2m3 order(s) stuck:\n- PSA1 (2 h old)\u001b[22m\n\nexpect(received).toBe(expected)\n\nExpected: 0\nReceived: 3';
  expect(cleanErrorMessage(raw)).toBe('3 order(s) stuck:\n- PSA1 (2 h old)');
});
