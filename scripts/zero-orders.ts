// Backfill $0 orders for past days (the 5-minute runs only see the last 3 hours).
//
//   npm run zero-orders              # last 5 days
//   npm run zero-orders -- --days 2   # fewer days (at most ZERO_ORDERS_KEEP_DAYS = 5)
//
// Read-only. Saves order number, time, statuses, payment method and coupons to
// state/zero-orders.json, never the customer's email (the dashboard looks that up live).
import { parseArgs } from 'node:util';
import { loadScapiConfig } from '../src/config.ts';
import { findZeroOrders, loadZeroOrders, mergeZeroOrders, saveZeroOrders, ZERO_ORDERS_KEEP_DAYS } from '../src/orders/zero.ts';
import { ScapiOrdersClient } from '../src/scapi/client.ts';

const { values: args } = parseArgs({ options: { days: { type: 'string', default: '5' } } });
const days = Math.min(Number(args.days) || 5, ZERO_ORDERS_KEEP_DAYS);

const client = new ScapiOrdersClient(loadScapiConfig());
const now = new Date();
const since = new Date(now.getTime() - days * 86_400_000);

let list = loadZeroOrders();
for (const siteId of client.siteIds) {
  process.stdout.write(`${siteId}: reading orders since ${since.toISOString()} …`);
  const orders = await client.ordersCreatedSince(siteId, since, {}, {
    maxOrders: 100_000,
    onProgress: (n) => process.stdout.write(`\r${siteId}: ${n} orders read …   `),
  });
  const found = findZeroOrders(siteId, orders, now);
  list = mergeZeroOrders(list, found, now);
  console.log(`\r${siteId}: ${orders.length} orders in ${days} days, ${found.length} at $0 or less.`);
  const perDay = new Map<string, number>();
  for (const z of found) perDay.set(z.createdAt.slice(0, 10), (perDay.get(z.createdAt.slice(0, 10)) ?? 0) + 1);
  for (const [day, n] of [...perDay].sort()) console.log(`  ${day} (UTC)  ${n}`);
}
saveZeroOrders(list);
console.log(`Saved ${list.length} $0 orders → state/zero-orders.json. See the dashboard's "$0 orders" panel.`);
