// Alert limits, set from the 2026-11-30 discovery run (23,062 AMER orders, Nov 16–30).
// Re-run `npm run discover` after big changes (new payment method, peak season ending) and revisit.
//
// What the data showed about the normal order flow:
//   placed:   status=new, export=ready → exported within ~5–10 min, pay=not_paid, ship=not_shipped
//   shipped:  status=completed, pay=paid, ship=shipped (p50 ~9 h, p90 ~2.2 d, p99 ~5.2 d after creation)
//   SCAPI order search never returns status created/failed, so payment declines are not visible here.

export const thresholds = {
  /** How far back the "recent orders" snapshot reaches. Must cover the longest window below, and is the longest silence the monitor can measure. */
  recentLookbackMinutes: 180,

  orderFlow: {
    windowMinutes: 30,
    /**
     * Only count orders created by these (empty = all). TikTok orders are imported by a job in
     * batches, so they would hide a storefront outage. Baseline is built with the same filter.
     */
    createdBy: ['storefront'] as string[],
    /** Critical: zero orders in the window when the baseline expects at least this many. */
    zeroOrdersMinExpected: 5,
    /** Warning: fewer than this fraction of the baseline... */
    lowVolumeFraction: 0.25,
    /** ...but only when the baseline expects at least this many (avoids noise at night). */
    lowVolumeMinExpected: 12,
    /**
     * Critical: no storefront order for longer than chance explains. The silence allowed follows
     * the usual rate for the hour: about 10 min at busy hours, 30+ min in the quietest ones.
     * Replayed every 5 min over Nov 17–30: 1 in 1,000 raised 1 false alarm in 13 days; 1 in 10,000
     * raised none. The 30-min "orders are arriving" check above stays as the backstop.
     */
    silence: {
      /** Alert when a silence this long had less than this chance of happening by luck. */
      maxChance: 1 / 10_000,
      /** Never alert on a gap shorter than this (orders reach SCAPI search with a short delay). */
      minMinutes: 10,
    },
  },

  /**
   * Self-updating baseline. Every run records storefront and all orders per UTC hour in
   * state/order-counts.json. "Usual" for a weekday and hour is the median of the same hour in the
   * last `weeks` weeks. config/baseline.json (discovery) fills hours with fewer than `minSamples`.
   */
  learnedBaseline: {
    weeks: 4,
    minSamples: 2,
    /** Hours are recorded only once this many minutes have passed since they ended. */
    settleMinutes: 10,
    /** Hour counts older than this are dropped. */
    keepDays: 35,
    /**
     * UTC days not counted as "usual": sales and holidays. Black Friday weekend 2026 had about 2x
     * the orders of the week before. Add next year's sale days here.
     */
    excludeDays: ['2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01'] as string[],
  },

  paymentMix: {
    windowMinutes: 120,
    /** Alert on a payment method with 0 orders only when its baseline expects at least this many. */
    minExpectedToEvaluate: 5,
    /** Ignore methods below this share of orders in the baseline. */
    minBaselineShare: 0.01,
    /** Methods no longer in use. Braintree (ApplePay, CREDIT_CARD) had no orders after 2026-11-17. */
    ignore: ['ApplePay', 'CREDIT_CARD'] as string[],
  },

  readyForExport: {
    /** Orders normally move ready → exported in ~5–10 min. */
    maxMinutes: 60,
    lookbackDays: 7,
  },

  exportFailed: {
    lookbackDays: 7,
  },

  exportedNotShipped: {
    enabled: true,
    /** p99 was 5.2 days during Black Friday week. */
    maxDays: 7,
    lookbackDays: 21,
  },

  dataCompleteness: {
    windowMinutes: 120,
    /** Give async integrations (Signifyd, Adyen notifications) time to write before checking. */
    graceMinutes: 15,
    checks: {
      email: true,
      productItems: true,
      /** Negative totals are a bug (9 orders at -0.01/-0.02 seen). $0 orders are legitimate (~9%). */
      nonNegativeTotal: true,
      /** Only required when the order total is above 0 (free orders carry no payment). */
      paymentInstrument: true,
      paymentTransactionId: true,
      /** Off: 3,869 healthy placed orders have no billing address. */
      billingAddress: false,
      shippingAddress: true,
      shippingMethod: true,
    },
    /** Payment methods that never carry a payment transaction ID. */
    noTransactionIdMethods: ['TikTok'] as string[],
    /** Custom attributes every placed order must have. */
    requiredOnEveryOrder: [] as string[],
    /**
     * Attributes required per payment method, checked on the order, its payment instrument and
     * its transaction. Each was on >= 99.5% of that method's orders in discovery.
     */
    requiredByPaymentMethod: {
      AdyenComponent: ['c_Adyen_pspReference', 'c_Adyen_eventCode', 'c_SignifydCaseID', 'c_vertex_taxation_details'],
      DW_APPLE_PAY: ['c_Adyen_pspReference', 'c_Adyen_eventCode', 'c_SignifydCaseID', 'c_vertex_taxation_details'],
      PayPal: ['c_vertex_taxation_details'],
      GLOBALE: ['c_geOrderNumber', 'c_geCartId'],
      TikTok: ['c_as_order_number', 'c_vertex_taxation_details'],
    } as Record<string, string[]>,
  },

  /** Order statuses that mean "placed". */
  placedStatuses: ['new', 'completed'] as string[],

  /** Max order numbers listed in one alert. */
  maxOrdersInAlert: 15,
};

export type Thresholds = typeof thresholds;
