import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from './config.ts';

export const BASELINE_FILE = path.join(PROJECT_ROOT, 'config', 'baseline.json');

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
}

export interface Baseline {
  generatedAt: string;
  days: number;
  sites: Record<string, SiteBaseline>;
}

export function loadBaseline(): Baseline | null {
  if (!existsSync(BASELINE_FILE)) return null;
  return JSON.parse(readFileSync(BASELINE_FILE, 'utf8')) as Baseline;
}

/** Expected orders between `end - windowMinutes` and `end`, from the hourly baseline. */
export function expectedOrders(site: SiteBaseline, end: Date, windowMinutes: number): number {
  let expected = 0;
  const stepMs = 5 * 60_000;
  const start = end.getTime() - windowMinutes * 60_000;
  for (let t = start; t < end.getTime(); t += stepMs) {
    const d = new Date(t);
    expected += (site.ordersPerHour[d.getUTCDay()]?.[d.getUTCHours()] ?? 0) * (stepMs / 3_600_000);
  }
  return expected;
}
