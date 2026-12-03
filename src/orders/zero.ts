// $0 orders: placed orders whose total is $0 or less (e.g. a customer-service coupon covering
// everything, or a rounding error). Each 5-minute run adds the ones it sees to state/zero-orders.json;
// `npm run zero-orders` backfills past days.
//
// No customer data on disk: the file holds order number, time, statuses, payment method and the
// coupons/promotions that made it $0. The dashboard looks up the customer's email live from SCAPI
// and keeps it in memory only.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from '../config.ts';
import { createdAt } from '../scapi/client.ts';
import type { Order } from '../scapi/types.ts';

export const ZERO_ORDERS_FILE = path.join(PROJECT_ROOT, 'state', 'zero-orders.json');
/** Kept on disk and shown on the dashboard. */
export const ZERO_ORDERS_KEEP_DAYS = 5;
const DAY = 86_400_000;

export interface ZeroOrder {
  orderNo: string;
  siteId: string;
  createdAt: string;
  total: number;
  currency: string | null;
  status: string | null;
  paymentStatus: string | null;
  exportStatus: string | null;
  createdBy: string | null;
  paymentMethods: string[];
  /** Coupon codes applied (the usual reason for a $0 order). */
  coupons: string[];
  /** Promotion IDs of the order, item and shipping discounts. */
  promotions: string[];
  items: number;
  /** When a run last saw it (statuses are refreshed then). */
  seenAt: string;
}

interface Adjustment {
  promotionId?: string;
  couponCode?: string;
}

const uniq = (xs: Array<string | undefined | null>) => [...new Set(xs.filter((x): x is string => !!x))];

/** Total is a number and $0 or less. A missing total is not counted (that is a data problem, checked elsewhere). */
export const isZeroOrder = (o: Order) => typeof o.orderTotal === 'number' && o.orderTotal <= 0;

export function toZeroOrder(siteId: string, o: Order, now: Date): ZeroOrder {
  const adjustments: Adjustment[] = [
    ...((o.orderPriceAdjustments as Adjustment[] | undefined) ?? []),
    ...(o.productItems ?? []).flatMap((i) => (i.priceAdjustments as Adjustment[] | undefined) ?? []),
    ...((o.shippingItems as Array<{ priceAdjustments?: Adjustment[] }> | undefined) ?? []).flatMap((s) => s.priceAdjustments ?? []),
  ];
  return {
    orderNo: o.orderNo,
    siteId,
    createdAt: new Date(createdAt(o)).toISOString(),
    total: o.orderTotal ?? 0,
    currency: o.currency ?? null,
    status: o.status ?? null,
    paymentStatus: o.paymentStatus ?? null,
    exportStatus: o.exportStatus ?? null,
    createdBy: o.createdBy ?? null,
    paymentMethods: uniq((o.paymentInstruments ?? []).map((p) => p.paymentMethodId)),
    coupons: uniq([
      ...((o.couponItems as Array<{ code?: string }> | undefined) ?? []).map((c) => c.code),
      ...adjustments.map((a) => a.couponCode),
    ]),
    promotions: uniq(adjustments.map((a) => a.promotionId)),
    items: (o.productItems ?? []).reduce((n, i) => n + (i.quantity ?? 1), 0),
    seenAt: now.toISOString(),
  };
}

/**
 * Adds newly seen $0 orders to the list (an order seen again gets its fresh statuses), drops those
 * older than `keepDays`, newest first.
 */
export function mergeZeroOrders(existing: ZeroOrder[], found: ZeroOrder[], now: Date, keepDays = ZERO_ORDERS_KEEP_DAYS): ZeroOrder[] {
  const byKey = new Map(existing.map((z) => [`${z.siteId}/${z.orderNo}`, z]));
  for (const z of found) byKey.set(`${z.siteId}/${z.orderNo}`, z);
  const cutoff = now.getTime() - keepDays * DAY;
  return [...byKey.values()].filter((z) => Date.parse(z.createdAt) >= cutoff).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/** $0 orders among `orders` of one site. */
export const findZeroOrders = (siteId: string, orders: Order[], now: Date) =>
  orders.filter(isZeroOrder).map((o) => toZeroOrder(siteId, o, now));

export function loadZeroOrders(): ZeroOrder[] {
  if (!existsSync(ZERO_ORDERS_FILE)) return [];
  try {
    return JSON.parse(readFileSync(ZERO_ORDERS_FILE, 'utf8')) as ZeroOrder[];
  } catch {
    return [];
  }
}

export function saveZeroOrders(list: ZeroOrder[]) {
  mkdirSync(path.dirname(ZERO_ORDERS_FILE), { recursive: true });
  const tmp = `${ZERO_ORDERS_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(list, null, 1));
  renameSync(tmp, ZERO_ORDERS_FILE);
}

/** Adds the $0 orders found in `orders` to the saved list. Returns how many are new. */
export function recordZeroOrders(sites: Record<string, Order[]>, now: Date): number {
  const existing = loadZeroOrders();
  const known = new Set(existing.map((z) => `${z.siteId}/${z.orderNo}`));
  const found = Object.entries(sites).flatMap(([siteId, orders]) => findZeroOrders(siteId, orders, now));
  saveZeroOrders(mergeZeroOrders(existing, found, now));
  return found.filter((z) => !known.has(`${z.siteId}/${z.orderNo}`)).length;
}
