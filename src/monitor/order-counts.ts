// Orders per UTC hour, recorded after every run. They feed the self-updating baseline (src/baseline.ts),
// so "usual" follows the last few weeks without re-running discovery. Counts only: no order data.
import type { Thresholds } from '../../config/thresholds.ts';
import { hourKey, ORDER_COUNTS_FILE, readOrderCounts, writeOrderCounts, type HourCount, type OrderCounts } from '../baseline.ts';
import { flowOrders } from '../checks/rules.ts';
import { createdAt } from '../scapi/client.ts';
import type { Order } from '../scapi/types.ts';
import type { Snapshot } from './snapshot.ts';

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Orders per UTC hour, for every hour that lies wholly inside [fromMs, toMs). Hours with no orders count 0. */
export function countByHour(orders: Order[], fromMs: number, toMs: number, t: Thresholds): Record<string, HourCount> {
  const out: Record<string, HourCount> = {};
  for (let h = Math.ceil(fromMs / HOUR) * HOUR; h + HOUR <= toMs; h += HOUR) out[hourKey(h)] = { flow: 0, all: 0 };
  const flow = new Set(flowOrders(orders, t));
  for (const o of orders) {
    const c = out[hourKey(Math.floor(createdAt(o) / HOUR) * HOUR)];
    if (!c) continue;
    c.all += 1;
    if (flow.has(o)) c.flow += 1;
  }
  return out;
}

/** Adds fresh hour counts, keeping the larger count per hour (a later fetch only sees more orders), and drops old hours. */
export function mergeCounts(
  stored: Record<string, HourCount>,
  fresh: Record<string, HourCount>,
  now: Date,
  keepDays: number,
): Record<string, HourCount> {
  const out: Record<string, HourCount> = {};
  const cutoff = hourKey(now.getTime() - keepDays * DAY);
  for (const [key, c] of Object.entries(stored)) if (key >= cutoff) out[key] = c;
  for (const [key, c] of Object.entries(fresh)) {
    if (key < cutoff) continue;
    const prev = out[key];
    out[key] = prev ? { flow: Math.max(prev.flow, c.flow), all: Math.max(prev.all, c.all) } : c;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

/** Records the hours this run's snapshot fully covers. */
export function recordOrderCounts(snapshot: Snapshot, t: Thresholds, file = ORDER_COUNTS_FILE): OrderCounts {
  const counts = readOrderCounts(file);
  const now = new Date(snapshot.takenAt);
  const from = now.getTime() - t.recentLookbackMinutes * 60_000;
  const to = now.getTime() - t.learnedBaseline.settleMinutes * 60_000;
  for (const [siteId, snap] of Object.entries(snapshot.sites)) {
    counts[siteId] = mergeCounts(counts[siteId] ?? {}, countByHour(snap.recent, from, to, t), now, t.learnedBaseline.keepDays);
  }
  writeOrderCounts(counts, file);
  return counts;
}
