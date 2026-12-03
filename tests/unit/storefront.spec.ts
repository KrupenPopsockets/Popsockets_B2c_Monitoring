// Offline tests for the storefront journey results and alert rules. No browser. Run: npm run test:unit
import { expect, test } from '@playwright/test';
import {
  parseJourneys,
  stepTimesReliable,
  storefrontOutcomes,
  type JsonReport,
  type StorefrontRun,
  type StorefrontState,
} from '../../src/storefront/results.ts';
import { isBlockedHost, isForbiddenShopRequest } from '../../src/storefront/guard.ts';

const step = (title: string, ms: number, failed = false) => ({ title, duration: ms, ...(failed ? { error: { message: 'boom' } } : {}) });

const report: JsonReport = {
  suites: [
    {
      title: 'monitor/StorefrontJourney.spec.ts',
      suites: [
        {
          title: 'Storefront monitor',
          specs: [
            {
              title: 'Shopper journey: home, random category, random product, cart, checkout',
              tests: [
                {
                  status: 'unexpected',
                  results: [
                    { status: 'failed', duration: 9000, error: { message: 'first try' }, steps: [step('Home page', 3000, true)] },
                    {
                      status: 'failed',
                      duration: 12000,
                      error: { message: 'Error: Product page HTTP status\n\nExpected: < 400\nReceived: 503' },
                      steps: [step('Home page', 3000), step('Category page', 4000), step('Product page', 5000, true)],
                      annotations: [
                        { type: 'Category', description: '/en-us/grips (36 products on the first page)' },
                        { type: 'Server errors', description: '2: 503 /en-us/p/x.html' },
                      ],
                      attachments: [{ name: 'screenshot', path: '/tmp/a.png', contentType: 'image/png' }],
                    },
                  ],
                },
              ],
            },
            {
              title: 'Known product: product page, cart, checkout',
              tests: [
                {
                  status: 'flaky',
                  results: [
                    { status: 'failed', duration: 5000, error: { message: 'Error: timeout on add to cart' } },
                    {
                      status: 'passed',
                      duration: 16000,
                      steps: [step('Product page', 4000), step('Add product to cart', 6000), step('Verify Checkout page is opened', 1000)],
                      annotations: [{ type: 'Product', description: '807622 /p/grips/x.html' }, { type: 'Server errors', description: '0' }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  ],
};

test.describe('storefront results', () => {
  test('parses journeys, steps, notes and the failing step from the last attempt', () => {
    const [shopper, known] = parseJourneys(report);
    expect(shopper).toMatchObject({
      key: 'shopper-journey',
      name: 'Shopper journey',
      status: 'failed',
      seconds: 12,
      failedStep: 'Product page',
      category: '/en-us/grips (36 products on the first page)',
      serverErrors: 2,
      screenshotPath: '/tmp/a.png',
    });
    expect(shopper!.error).toContain('Product page HTTP status');
    expect(shopper!.steps.map((s) => s.ok)).toEqual([true, true, false]);

    expect(known).toMatchObject({ key: 'known-product', status: 'flaky', failedStep: null, error: null, serverErrors: 0 });
    expect(known!.flakyError).toContain('timeout on add to cart');
    expect(known!.steps.map((s) => s.title)).toEqual(['Product page', 'Add to cart', 'Checkout page']);
  });

  const run = (journeys: StorefrontRun['journeys'], ok = true): StorefrontRun => ({ at: '2026-12-02T10:00:00Z', seconds: 40, ok, problem: ok ? null : 'no report', journeys });
  const empty: StorefrontState = { lastRunAt: null, consecutiveFails: {} };
  const statusOf = (outcomes: ReturnType<typeof storefrontOutcomes>['outcomes'], key: string) => outcomes.find((o) => o.key === key)?.status;

  test('alerts only after 2 failed runs in a row; the known product is critical', () => {
    const journeys = parseJourneys(report);
    const first = storefrontOutcomes(run(journeys), empty, 2);
    expect(statusOf(first.outcomes, 'storefront:shopper-journey')).toBe('skipped');
    expect(first.state.consecutiveFails['shopper-journey']).toBe(1);
    // flaky counts as passing
    expect(statusOf(first.outcomes, 'storefront:known-product')).toBe('passed');

    const second = storefrontOutcomes(run(journeys), first.state, 2);
    const failed = second.outcomes.find((o) => o.key === 'storefront:shopper-journey');
    expect(failed).toMatchObject({ status: 'failed', severity: 'warning' });
    expect(failed?.status === 'failed' && failed.message).toContain('at step "Product page"');

    const knownFailing = journeys.map((j) => ({ ...j, key: 'known-product', status: 'failed' as const }));
    const k1 = storefrontOutcomes(run(knownFailing.slice(0, 1)), empty, 2);
    const k2 = storefrontOutcomes(run(knownFailing.slice(0, 1)), k1.state, 2);
    expect(k2.outcomes.find((o) => o.key === 'storefront:known-product')).toMatchObject({ status: 'failed', severity: 'critical' });
  });

  test('a broken run alerts on the runner and leaves journey counts alone', () => {
    const state: StorefrontState = { lastRunAt: null, consecutiveFails: { 'shopper-journey': 1 } };
    const r1 = storefrontOutcomes(run([], false), state, 2);
    expect(statusOf(r1.outcomes, 'storefront:runner')).toBe('skipped');
    const r2 = storefrontOutcomes(run([], false), r1.state, 2);
    expect(statusOf(r2.outcomes, 'storefront:runner')).toBe('failed');
    expect(r2.state.consecutiveFails['shopper-journey']).toBe(1);
  });

  test('a journey that no longer runs has its alert resolved', () => {
    const journeys = parseJourneys(report).filter((j) => j.key === 'known-product');
    const r = storefrontOutcomes(run(journeys), { lastRunAt: null, consecutiveFails: { old: 3 } }, 2, ['storefront:old', 'storefront:known-product']);
    expect(statusOf(r.outcomes, 'storefront:old')).toBe('passed');
    expect(r.state.consecutiveFails.old).toBeUndefined();
  });
});

test.describe('storefront safety guard', () => {
  const shop = 'www.popsockets.com';
  const at = (path: string, host = shop) => new URL(`https://${host}${path}`);
  const ctrl = (name: string) => at(`/on/demandware.store/Sites-AMER-Site/en_US/${name}`);

  test('blocks calls that place an order, send checkout data, log in or subscribe', () => {
    for (const name of [
      'CheckoutServices-PlaceOrder',
      'CheckoutShippingServices-SubmitShipping',
      'CheckoutServices-SubmitPayment',
      'CheckoutServices-SubmitCustomer',
      'Account-Login',
      'Account-SubmitRegistration',
      'EmailSubscribe-Subscribe',
      'Adyen-PaymentFromComponent',
      'PayPal-SubmitPayment',
    ]) {
      expect(isForbiddenShopRequest('POST', ctrl(name), shop), name).toBe(true);
    }
  });

  test('allows browsing and add to cart, and only judges writes to the shop itself', () => {
    expect(isForbiddenShopRequest('POST', ctrl('Cart-AddProduct'), shop)).toBe(false);
    expect(isForbiddenShopRequest('POST', ctrl('Product-CanBeAdded'), shop)).toBe(false);
    expect(isForbiddenShopRequest('GET', at('/en-us/checkout'), shop)).toBe(false);
    expect(isForbiddenShopRequest('GET', ctrl('Login-Show'), shop)).toBe(false);
    expect(isForbiddenShopRequest('POST', at('/v1/Login', 'other.example'), shop)).toBe(false);
  });

  test('drops Klaviyo and tracking hosts, including subdomains, but not the shop', () => {
    for (const host of ['static.klaviyo.com', 'a.klaviyo.com', 'klaviyo.com', 'tracker.popsockets.com', 'tr.runconverge.com', 'p.cquotient.com']) {
      expect(isBlockedHost(host), host).toBe(true);
    }
    for (const host of ['www.popsockets.com', 'notklaviyo.com', 'checkoutshopper-live.adyen.com', 'cdn.cquotient.com']) {
      expect(isBlockedHost(host), host).toBe(false);
    }
  });
});

test('step times count only when they fit inside the journey (no clock jump)', () => {
  const steps = (...s: number[]) => s.map((seconds) => ({ title: 'x', seconds, ok: true }));
  expect(stepTimesReliable({ seconds: 17.9, steps: steps(3.8, 8.3, 0.1, 5.1, 0.2) })).toBe(true);
  // 2 Dec 12:32 UTC: "Add to cart" 173.8 s inside a 46.7 s journey (Docker clock resynced after the Mac slept)
  expect(stepTimesReliable({ seconds: 46.7, steps: steps(4.2, 173.8, 0.2, 4.5, 0) })).toBe(false);
});
