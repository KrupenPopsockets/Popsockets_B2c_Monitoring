// Pure check logic: orders in, findings out. No API calls, so it is unit-tested offline.
import type { Thresholds } from '../../config/thresholds.ts';
import { expectedOrders, type SiteBaseline } from '../baseline.ts';
import { createdAt } from '../scapi/client.ts';
import type { Order } from '../scapi/types.ts';

const MINUTE = 60_000;

export const ageMinutes = (order: Order, now: Date) => (now.getTime() - createdAt(order)) / MINUTE;

export const inLastMinutes = (orders: Order[], now: Date, minutes: number) =>
  orders.filter((o) => ageMinutes(o, now) <= minutes);

export const olderThanMinutes = (orders: Order[], now: Date, minutes: number) =>
  orders.filter((o) => ageMinutes(o, now) > minutes);

export const paymentMethods = (order: Order): string[] => [
  ...new Set((order.paymentInstruments ?? []).map((pi) => pi.paymentMethodId ?? 'unknown')),
];

export const isPlaced = (order: Order, t: Thresholds) => t.placedStatuses.includes(order.status ?? '');

function present(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/** "PSA123 (45 min)" style list, capped, for alert text. Order numbers only, never customer data. */
export function formatOrders(orders: Order[], now: Date, max: number, detail?: (o: Order) => string): string {
  const lines = orders.slice(0, max).map((o) => {
    const age = ageMinutes(o, now);
    const ageText = age >= 2880 ? `${Math.round(age / 1440)} d` : age >= 120 ? `${Math.round(age / 60)} h` : `${Math.round(age)} min`;
    return `- ${o.orderNo} (${ageText} old${detail ? `; ${detail(o)}` : ''})`;
  });
  if (orders.length > max) lines.push(`- …and ${orders.length - max} more`);
  return lines.join('\n');
}

/** Missing or wrong data on a placed order. Returns human-readable problems. */
export function findDataProblems(order: Order, t: Thresholds): string[] {
  const c = t.dataCompleteness.checks;
  const problems: string[] = [];
  const pis = order.paymentInstruments ?? [];
  const shipments = order.shipments ?? [];

  if (c.email && !present(order.customerInfo?.email)) problems.push('no customer email');
  if (c.productItems && !present(order.productItems)) problems.push('no product items');
  const total = order.orderTotal;
  if (c.nonNegativeTotal && (typeof total !== 'number' || total < 0)) problems.push(`order total is ${total ?? 'missing'}`);
  if (c.paymentInstrument) {
    if (pis.length === 0 && (total ?? 0) > 0) problems.push('no payment instrument');
    else if (pis.some((pi) => !present(pi.paymentMethodId))) problems.push('payment instrument without payment method');
  }
  const noTxnMethods = t.dataCompleteness.noTransactionIdMethods;
  const missingTxn = pis.filter(
    (pi) => !noTxnMethods.includes(pi.paymentMethodId ?? '') && !present(pi.paymentTransaction?.transactionId),
  );
  if (c.paymentTransactionId && missingTxn.length > 0) {
    problems.push(`no payment transaction ID (${missingTxn.map((pi) => pi.paymentMethodId ?? 'unknown').join(', ')})`);
  }
  if (c.billingAddress && !present(order.billingAddress?.address1)) problems.push('no billing address');
  if (c.shippingAddress || c.shippingMethod) {
    if (shipments.length === 0) problems.push('no shipment');
    for (const s of shipments) {
      const a = s.shippingAddress;
      if (c.shippingAddress && !(present(a?.address1) && present(a?.countryCode) && present(a?.postalCode))) {
        problems.push(`shipment ${s.shipmentId}: incomplete shipping address`);
      }
      if (c.shippingMethod && !present(s.shippingMethod?.id)) problems.push(`shipment ${s.shipmentId}: no shipping method`);
    }
  }

  for (const attr of t.dataCompleteness.requiredOnEveryOrder) {
    if (!present(order[attr])) problems.push(`missing ${attr}`);
  }
  for (const pi of pis) {
    const required = t.dataCompleteness.requiredByPaymentMethod[pi.paymentMethodId ?? ''] ?? [];
    for (const attr of required) {
      if (!present(order[attr]) && !present(pi[attr]) && !present(pi.paymentTransaction?.[attr])) {
        problems.push(`${pi.paymentMethodId}: missing ${attr}`);
      }
    }
  }
  return problems;
}

/**
 * Status problems for one order, with the same limits as the monitor's status checks.
 * (The monitor finds these with SCAPI status filters; this is the single-order version.)
 */
export function findStatusProblems(order: Order, now: Date, t: Thresholds): string[] {
  const problems: string[] = [];
  const age = ageMinutes(order, now);
  const ageText = age >= 2880 ? `${(age / 1440).toFixed(1)} days` : age >= 120 ? `${(age / 60).toFixed(1)} h` : `${Math.round(age)} min`;
  if (order.status === 'new' && order.exportStatus === 'ready' && age > t.readyForExport.maxMinutes) {
    problems.push(`waiting in "ready for export" for ${ageText} (limit ${t.readyForExport.maxMinutes} min): check the export job`);
  }
  if (order.exportStatus === 'failed') problems.push('export status is "failed"');
  if (
    order.status === 'new' &&
    order.exportStatus === 'exported' &&
    order.shippingStatus === 'not_shipped' &&
    age > t.exportedNotShipped.maxDays * 1440
  ) {
    problems.push(`exported but not shipped after ${ageText} (limit ${t.exportedNotShipped.maxDays} days)`);
  }
  return problems;
}

export type FlowVerdict =
  | { kind: 'no-baseline'; actual: number }
  | { kind: 'too-quiet-to-judge'; actual: number; expected: number }
  | { kind: 'ok' | 'low' | 'zero'; actual: number; expected: number };

/** Orders that count toward order flow (and its baseline): by default storefront orders only. */
export function flowOrders(orders: Order[], t: Thresholds): Order[] {
  const createdBy = t.orderFlow.createdBy;
  return createdBy.length ? orders.filter((o) => createdBy.includes(o.createdBy ?? '')) : orders;
}

/** Compares orders in the last window with the baseline for this weekday and hour. */
export function judgeOrderFlow(recent: Order[], site: SiteBaseline | undefined, now: Date, t: Thresholds): FlowVerdict {
  const { windowMinutes, zeroOrdersMinExpected, lowVolumeFraction, lowVolumeMinExpected } = t.orderFlow;
  const actual = inLastMinutes(flowOrders(recent, t), now, windowMinutes).length;
  if (!site) return { kind: 'no-baseline', actual };
  const expected = expectedOrders(site, now, windowMinutes);
  if (actual === 0 && expected >= zeroOrdersMinExpected) return { kind: 'zero', actual, expected };
  if (expected >= lowVolumeMinExpected && actual < expected * lowVolumeFraction) return { kind: 'low', actual, expected };
  if (expected < zeroOrdersMinExpected) return { kind: 'too-quiet-to-judge', actual, expected };
  return { kind: 'ok', actual, expected };
}

export interface SilenceVerdict {
  kind: 'no-baseline' | 'ok' | 'silent';
  /** Minutes since the newest order-flow order. With none in the snapshot: the lookback, a lower bound. */
  silentMinutes: number;
  /** Newest order-flow order (ISO), or null when none is in the snapshot. */
  lastOrderAt: string | null;
  /** Orders the baseline expected during the silence. */
  expected: number;
  /** A silence ending now alerts once longer than this (null: not within the lookback, the hour is too quiet). */
  limitMinutes: number | null;
}

/**
 * Has the order flow stopped? Orders arrive at random, so some silence is normal. Alert when the
 * baseline expected so many orders during the silence that seeing none has less than
 * `silence.maxChance` chance (Poisson: chance of 0 = e^-expected).
 */
export function judgeOrderSilence(recent: Order[], site: SiteBaseline | undefined, now: Date, t: Thresholds): SilenceVerdict {
  const { maxChance, minMinutes } = t.orderFlow.silence;
  const newest = Math.max(-Infinity, ...flowOrders(recent, t).map(createdAt));
  const lastOrderAt = Number.isFinite(newest) ? new Date(newest).toISOString() : null;
  const silentMinutes = lastOrderAt ? Math.max(0, (now.getTime() - newest) / MINUTE) : t.recentLookbackMinutes;
  if (!site) return { kind: 'no-baseline', silentMinutes, lastOrderAt, expected: 0, limitMinutes: null };

  const needed = -Math.log(maxChance);
  const expected = expectedOrders(site, now, silentMinutes);
  let limitMinutes: number | null = null;
  for (let m = minMinutes; m <= t.recentLookbackMinutes; m++) {
    if (expectedOrders(site, now, m) >= needed) {
      limitMinutes = m;
      break;
    }
  }
  const silent = silentMinutes >= minMinutes && expected >= needed;
  return { kind: silent ? 'silent' : 'ok', silentMinutes, lastOrderAt, expected, limitMinutes };
}

export interface MissingMethod {
  paymentMethodId: string;
  baselineShare: number;
  expected: number;
}

/** Payment methods that normally appear but had zero orders in the window. */
export function findMissingPaymentMethods(
  recent: Order[],
  site: SiteBaseline,
  now: Date,
  t: Thresholds,
): MissingMethod[] {
  const { windowMinutes, minExpectedToEvaluate, minBaselineShare, ignore } = t.paymentMix;
  const windowOrders = inLastMinutes(recent, now, windowMinutes);
  const seen = new Set(windowOrders.flatMap(paymentMethods));
  // Shares are of all orders, so use the all-orders hourly baseline when present.
  const expectedTotal = expectedOrders({ ...site, ordersPerHour: site.allOrdersPerHour ?? site.ordersPerHour }, now, windowMinutes);
  return Object.entries(site.paymentMethodShare)
    .filter(([id, share]) => share >= minBaselineShare && !ignore.includes(id))
    .map(([paymentMethodId, baselineShare]) => ({ paymentMethodId, baselineShare, expected: expectedTotal * baselineShare }))
    .filter((m) => m.expected >= minExpectedToEvaluate && !seen.has(m.paymentMethodId));
}
