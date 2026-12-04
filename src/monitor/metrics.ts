// Numbers saved after every run, for the dashboard's current view and its charts (kept HISTORY_DAYS days).
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Thresholds } from '../../config/thresholds.ts';
import { expectedOrders, type Baseline, type SiteBaseline } from '../baseline.ts';
import {
  findDataProblems,
  flowOrders,
  inLastMinutes,
  isPlaced,
  judgeOrderSilence,
  olderThanMinutes,
  paymentMethods,
} from '../checks/rules.ts';
import { PROJECT_ROOT } from '../config.ts';
import { createdAt } from '../scapi/client.ts';
import type { Snapshot, SiteSnapshot } from './snapshot.ts';

export const METRICS_FILE = path.join(PROJECT_ROOT, 'reports', 'metrics.jsonl');
export const RUNS_FILE = path.join(PROJECT_ROOT, 'reports', 'runs.jsonl');
const LAST_SEEN_FILE = path.join(PROJECT_ROOT, 'state', 'payment-last-seen.json');
export const HISTORY_DAYS = 20;

export interface MethodMetrics {
  last2h: number;
  expected2h: number | null;
  baselineShare: number | null;
  lastSeen: string | null;
  ignored: boolean;
}

export interface SiteMetrics {
  /** Storefront orders created in the order-flow window (30 min). */
  flowActual: number;
  flowExpected: number | null;
  /** Newest storefront order (ISO; null when none in the 3 h snapshot), and the silence that would alert right now. */
  lastFlowOrderAt?: string | null;
  silenceLimitMinutes?: number | null;
  /** All orders created in the last hour, and the status mix of the recent window. */
  ordersLastHour: number;
  recentByStatus: Record<string, number>;
  methods: Record<string, MethodMetrics>;
  readyForExport: number;
  readyStuck: number;
  exportFailed: number;
  exportedNotShipped: number;
  lateShipments: number;
  placedChecked: number;
  dataProblemOrders: number;
}

export interface MetricsRecord {
  at: string;
  sites: Record<string, SiteMetrics>;
}

export function computeSiteMetrics(
  snap: SiteSnapshot,
  base: SiteBaseline | undefined,
  now: Date,
  t: Thresholds,
  lastSeen: Record<string, string>,
): SiteMetrics {
  const recent = snap.recent;
  const window2h = inLastMinutes(recent, now, t.paymentMix.windowMinutes);
  const expectedAll2h = base
    ? expectedOrders({ ...base, ordersPerHour: base.allOrdersPerHour ?? base.ordersPerHour }, now, t.paymentMix.windowMinutes)
    : null;

  const methodIds = new Set([...Object.keys(base?.paymentMethodShare ?? {}), ...recent.flatMap(paymentMethods)]);
  const methods: Record<string, MethodMetrics> = {};
  for (const id of methodIds) {
    const share = base?.paymentMethodShare[id] ?? null;
    methods[id] = {
      last2h: window2h.filter((o) => paymentMethods(o).includes(id)).length,
      expected2h: expectedAll2h !== null && share !== null ? +(expectedAll2h * share).toFixed(1) : null,
      baselineShare: share,
      lastSeen: lastSeen[id] ?? null,
      ignored: t.paymentMix.ignore.includes(id),
    };
  }

  const recentByStatus: Record<string, number> = {};
  for (const o of recent) {
    const key = `${o.status}/${o.exportStatus}`;
    recentByStatus[key] = (recentByStatus[key] ?? 0) + 1;
  }

  const dataWindow = olderThanMinutes(inLastMinutes(recent, now, t.dataCompleteness.windowMinutes), now, t.dataCompleteness.graceMinutes)
    .filter((o) => isPlaced(o, t));

  const silence = judgeOrderSilence(recent, base, now, t);

  return {
    flowActual: inLastMinutes(flowOrders(recent, t), now, t.orderFlow.windowMinutes).length,
    flowExpected: base ? +expectedOrders(base, now, t.orderFlow.windowMinutes).toFixed(1) : null,
    lastFlowOrderAt: silence.lastOrderAt,
    silenceLimitMinutes: silence.limitMinutes,
    ordersLastHour: inLastMinutes(recent, now, 60).length,
    recentByStatus,
    methods,
    readyForExport: snap.readyForExport.length,
    readyStuck: olderThanMinutes(snap.readyForExport, now, t.readyForExport.maxMinutes).length,
    exportFailed: snap.exportFailed.length,
    exportedNotShipped: snap.exportedNotShipped.length,
    lateShipments: olderThanMinutes(snap.exportedNotShipped, now, t.exportedNotShipped.maxDays * 1440).length,
    placedChecked: dataWindow.length,
    dataProblemOrders: dataWindow.filter((o) => findDataProblems(o, t).length > 0).length,
  };
}

/** Newest order per payment method, kept across runs (seeded from the discovery baseline). */
export function updateLastSeen(snapshot: Snapshot, baseline: Baseline | null): Record<string, Record<string, string>> {
  const stored: Record<string, Record<string, string>> = existsSync(LAST_SEEN_FILE)
    ? JSON.parse(readFileSync(LAST_SEEN_FILE, 'utf8'))
    : {};
  for (const [siteId, snap] of Object.entries(snapshot.sites)) {
    const site = { ...(baseline?.sites[siteId]?.lastSeenByPaymentMethod ?? {}), ...(stored[siteId] ?? {}) };
    for (const o of snap.recent) {
      for (const pm of paymentMethods(o)) {
        if (!site[pm] || createdAt(o) > Date.parse(site[pm]!)) site[pm] = new Date(createdAt(o)).toISOString();
      }
    }
    stored[siteId] = site;
  }
  mkdirSync(path.dirname(LAST_SEEN_FILE), { recursive: true });
  writeFileSync(LAST_SEEN_FILE, JSON.stringify(stored, null, 2));
  return stored;
}

export function computeMetrics(snapshot: Snapshot, baseline: Baseline | null, t: Thresholds): MetricsRecord {
  const lastSeen = updateLastSeen(snapshot, baseline);
  const now = new Date(snapshot.takenAt);
  const sites: Record<string, SiteMetrics> = {};
  for (const [siteId, snap] of Object.entries(snapshot.sites)) {
    sites[siteId] = computeSiteMetrics(snap, baseline?.sites[siteId], now, t, lastSeen[siteId] ?? {});
  }
  return { at: snapshot.takenAt, sites };
}

export function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as T];
      } catch {
        return [];
      }
    });
}

/** Appends a record and drops anything older than HISTORY_DAYS. */
export function appendWithRetention<T extends { at: string }>(file: string, record: T) {
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(record) + '\n');
  const cutoff = Date.now() - HISTORY_DAYS * 86_400_000;
  const rows = readJsonl<{ at: string }>(file);
  if (rows.length && Date.parse(rows[0]!.at) < cutoff) {
    writeFileSync(file, rows.filter((r) => Date.parse(r.at) >= cutoff).map((r) => JSON.stringify(r)).join('\n') + '\n');
  }
}
