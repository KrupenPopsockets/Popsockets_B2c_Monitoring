import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { thresholds as defaultThresholds, type Thresholds } from '../config/thresholds.ts';
import { PROJECT_ROOT } from './config.ts';

export const BASELINE_FILE = path.join(PROJECT_ROOT, 'config', 'baseline.json');
/** Orders per UTC hour, recorded by every run (see recordOrderCounts). */
export const ORDER_COUNTS_FILE = path.join(PROJECT_ROOT, 'state', 'order-counts.json');

const DAY = 86_400_000;

export interface SiteBaseline {
  /** Average order-flow orders (see thresholds.orderFlow.createdBy) per hour, [UTC weekday 0=Sun][UTC hour]. */
  ordersPerHour: number[][];
  /** Same, for all orders (incl. imported TikTok orders). Used with paymentMethodShare. */
  allOrdersPerHour?: number[][];
  /** Newest order seen per paymentMethodId when the baseline was built (ISO time). */
  lastSeenByPaymentMethod?: Record<string, string>;
  /** Share of orders (0..1) that used each paymentMethodId. */
  paymentMethodShare: Record<string, number>;
  /** Share of orders that ended status=failed. */
  failedShare: number;
  /** Weekday-hours (of 168) whose usual count comes from recent weeks rather than discovery. */
  learnedHours?: number;
}

export interface Baseline {
  /** When discovery built config/baseline.json. */
  generatedAt: string;
  days: number;
  sites: Record<string, SiteBaseline>;
  /** Set when recent hour counts were blended in. */
  learned?: { weeks: number; asOf: string };
}

/** Orders created in one UTC hour. */
export interface HourCount {
  /** Order-flow orders (storefront). */
  flow: number;
  all: number;
}

/** siteId → 'YYYY-MM-DDTHH' (UTC hour) → counts. */
export type OrderCounts = Record<string, Record<string, HourCount>>;

export const hourKey = (ms: number) => new Date(ms).toISOString().slice(0, 13);

/** The discovery baseline only (config/baseline.json). */
export function loadStaticBaseline(): Baseline | null {
  if (!existsSync(BASELINE_FILE)) return null;
  return JSON.parse(readFileSync(BASELINE_FILE, 'utf8')) as Baseline;
}

export function readOrderCounts(file = ORDER_COUNTS_FILE): OrderCounts {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as OrderCounts;
  } catch {
    return {};
  }
}

export function writeOrderCounts(counts: OrderCounts, file = ORDER_COUNTS_FILE) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(counts));
  renameSync(tmp, file);
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/**
 * Usual orders per [UTC weekday][UTC hour]: the median of that hour over the last `weeks` weeks,
 * skipping excluded days. null where fewer than `minSamples` weeks were recorded.
 */
export function learnHourly(
  counts: Record<string, HourCount>,
  field: keyof HourCount,
  now: Date,
  cfg: Thresholds['learnedBaseline'],
): (number | null)[][] {
  const samples = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => [] as number[]));
  const from = now.getTime() - cfg.weeks * 7 * DAY;
  for (const [key, c] of Object.entries(counts)) {
    const ms = Date.parse(`${key}:00:00Z`);
    if (!(ms >= from && ms + 3_600_000 <= now.getTime()) || cfg.excludeDays.includes(key.slice(0, 10))) continue;
    const d = new Date(ms);
    samples[d.getUTCDay()]![d.getUTCHours()]!.push(c[field]);
  }
  return samples.map((row) => row.map((xs) => (xs.length >= cfg.minSamples ? +median(xs).toFixed(2) : null)));
}

/** The discovery baseline, with every weekday-hour that has enough recent history replaced by its recent median. */
export function withLearned(statik: Baseline | null, counts: OrderCounts, now: Date, t: Thresholds): Baseline | null {
  const siteIds = new Set([...Object.keys(statik?.sites ?? {}), ...Object.keys(counts)]);
  const sites: Record<string, SiteBaseline> = {};
  for (const siteId of siteIds) {
    const base = statik?.sites[siteId];
    const flow = learnHourly(counts[siteId] ?? {}, 'flow', now, t.learnedBaseline);
    const all = learnHourly(counts[siteId] ?? {}, 'all', now, t.learnedBaseline);
    const learnedHours = flow.flat().filter((v) => v !== null).length;
    if (!base && learnedHours === 0) continue;
    const fill = (learned: (number | null)[][], fallback: number[][] | undefined) =>
      learned.map((row, dow) => row.map((v, h) => v ?? fallback?.[dow]?.[h] ?? 0));
    sites[siteId] = {
      paymentMethodShare: {},
      failedShare: 0,
      ...base,
      ordersPerHour: fill(flow, base?.ordersPerHour),
      allOrdersPerHour: fill(all, base?.allOrdersPerHour ?? base?.ordersPerHour),
      learnedHours,
    };
  }
  if (Object.keys(sites).length === 0) return statik;
  return {
    generatedAt: statik?.generatedAt ?? now.toISOString(),
    days: statik?.days ?? 0,
    sites,
    learned: { weeks: t.learnedBaseline.weeks, asOf: now.toISOString() },
  };
}

/** The baseline the checks and the dashboard use: discovery, updated from recent weeks of hour counts. */
export function loadBaseline(now = new Date(), t: Thresholds = defaultThresholds): Baseline | null {
  return withLearned(loadStaticBaseline(), readOrderCounts(), now, t);
}

/** Expected orders between `end - windowMinutes` and `end`, from the hourly baseline. */
export function expectedOrders(site: SiteBaseline, end: Date, windowMinutes: number): number {
  let expected = 0;
  const stepMs = 5 * 60_000;
  const start = end.getTime() - windowMinutes * 60_000;
  for (let t = start; t < end.getTime(); t += stepMs) {
    const d = new Date(t);
    const ms = Math.min(stepMs, end.getTime() - t);
    expected += (site.ordersPerHour[d.getUTCDay()]?.[d.getUTCHours()] ?? 0) * (ms / 3_600_000);
  }
  return expected;
}
