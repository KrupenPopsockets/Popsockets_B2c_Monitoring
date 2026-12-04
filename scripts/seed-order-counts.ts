// Seeds state/order-counts.json (the self-updating baseline) with past weeks, so it does not
// start empty. The scheduler keeps it up to date from then on; run this once, or after a long outage.
//
//   npm run baseline:seed                 # last 28 days: discovery cache, then SCAPI for the rest
//   npm run baseline:seed -- --days 14
//   npm run baseline:seed -- --no-fetch   # discovery cache only, no SCAPI calls
//
// Read-only. Writes counts per UTC hour only, no order data.
import { createReadStream, existsSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { createGunzip } from 'node:zlib';
import { thresholds } from '../config/thresholds.ts';
import { readOrderCounts, writeOrderCounts } from '../src/baseline.ts';
import { configuredSiteIds, loadScapiConfig, PROJECT_ROOT } from '../src/config.ts';
import { countByHour, mergeCounts } from '../src/monitor/order-counts.ts';
import { ScapiOrdersClient } from '../src/scapi/client.ts';
import type { Order } from '../src/scapi/types.ts';

const { values: args } = parseArgs({
  options: {
    days: { type: 'string', default: '28' },
    'no-fetch': { type: 'boolean', default: false },
  },
});

const DAY = 86_400_000;
const now = new Date();
const since = now.getTime() - Number(args.days) * DAY;
const until = now.getTime() - thresholds.learnedBaseline.settleMinutes * 60_000;

/** The discovery cache (reports/cache/orders-<site>.jsonl.gz): its orders and the period it covers. */
async function readDiscoveryCache(siteId: string): Promise<{ orders: Order[]; from: number; to: number } | null> {
  const file = path.join(PROJECT_ROOT, 'reports', 'cache', `orders-${siteId}.jsonl.gz`);
  if (!existsSync(file)) return null;
  const orders: Order[] = [];
  let meta: { fetchedAt: string; days: number } | null = null;
  for await (const line of createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity })) {
    if (!line) continue;
    const row = JSON.parse(line);
    if (row.meta) meta = row.meta;
    else orders.push(row as Order);
  }
  if (!meta) return null;
  const to = Date.parse(meta.fetchedAt);
  return { orders, from: to - meta.days * DAY, to };
}

async function main() {
  const client = args['no-fetch'] ? null : new ScapiOrdersClient(loadScapiConfig());
  const counts = readOrderCounts();
  for (const siteId of configuredSiteIds()) {
    let site = counts[siteId] ?? {};
    let fetchFrom = since;

    const cache = await readDiscoveryCache(siteId);
    if (cache && cache.to > since) {
      const fresh = countByHour(cache.orders, Math.max(since, cache.from), Math.min(cache.to, until), thresholds);
      site = mergeCounts(site, fresh, now, thresholds.learnedBaseline.keepDays);
      console.log(`${siteId}: ${Object.keys(fresh).length} hours from the discovery cache (${new Date(cache.from).toISOString().slice(0, 10)} to ${new Date(cache.to).toISOString().slice(0, 16)})`);
      // SCAPI search has no end date: fetch only what came after the cache, even if the cache starts later than --days.
      fetchFrom = cache.to;
    }

    if (client && fetchFrom < until) {
      console.log(`${siteId}: fetching orders since ${new Date(fetchFrom).toISOString()} from SCAPI …`);
      const started = Date.now();
      const orders = await client.ordersCreatedSince(siteId, new Date(fetchFrom), {}, { maxOrders: 60_000 });
      const fresh = countByHour(orders, fetchFrom, until, thresholds);
      site = mergeCounts(site, fresh, now, thresholds.learnedBaseline.keepDays);
      console.log(`${siteId}: ${orders.length} orders, ${Object.keys(fresh).length} hours (${Math.round((Date.now() - started) / 1000)} s)`);
    }
    counts[siteId] = site;
  }
  writeOrderCounts(counts);
  console.log('Saved state/order-counts.json');
}

main().catch((err) => {
  console.error(`Seeding failed: ${(err as Error).message}`);
  process.exit(1);
});
