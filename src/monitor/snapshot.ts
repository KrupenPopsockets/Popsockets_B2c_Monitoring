// One SCAPI fetch per run. The checks and the dashboard both read this snapshot,
// so they always agree and a retried check never calls SCAPI again.
// Orders are redacted before they are written: no customer data on disk.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Thresholds } from '../../config/thresholds.ts';
import { PROJECT_ROOT } from '../config.ts';
import { redact } from '../redact.ts';
import type { ScapiOrdersClient } from '../scapi/client.ts';
import type { Order } from '../scapi/types.ts';

export const SNAPSHOT_FILE = path.join(PROJECT_ROOT, 'state', 'snapshot.json');
const DAY = 86_400_000;

export interface SiteSnapshot {
  /** Orders created in the recent lookback window, redacted but complete (for data checks). */
  recent: Order[];
  /** status=new, export=ready. Slim (statuses, dates, methods only). */
  readyForExport: Order[];
  exportFailed: Order[];
  /** status=new, exported, not shipped. Slim. */
  exportedNotShipped: Order[];
}

export interface Snapshot {
  takenAt: string;
  seconds: number;
  sites: Record<string, SiteSnapshot>;
}

/** Just what the status checks and the dashboard need. */
export function slim(o: Order): Order {
  return {
    orderNo: o.orderNo,
    status: o.status,
    exportStatus: o.exportStatus,
    paymentStatus: o.paymentStatus,
    shippingStatus: o.shippingStatus,
    confirmationStatus: o.confirmationStatus,
    createdBy: o.createdBy,
    creationDate: o.creationDate,
    lastModified: o.lastModified,
    orderTotal: o.orderTotal,
    currency: o.currency,
    paymentInstruments: (o.paymentInstruments ?? []).map((pi) => ({ paymentMethodId: pi.paymentMethodId })),
    shipments: (o.shipments ?? []).map((s) => ({
      shipmentId: s.shipmentId,
      shippingMethod: { id: s.shippingMethod?.id },
      shippingAddress: { countryCode: s.shippingAddress?.countryCode },
    })),
  };
}

export async function takeSnapshot(client: ScapiOrdersClient, t: Thresholds, now: Date): Promise<Snapshot> {
  const started = Date.now();
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const sites: Record<string, SiteSnapshot> = {};
  for (const siteId of client.siteIds) {
    const [recent, ready, failed, late] = await Promise.all([
      client.ordersCreatedSince(siteId, ago(t.recentLookbackMinutes * 60_000)),
      client.ordersCreatedSince(siteId, ago(t.readyForExport.lookbackDays * DAY), { exportStatus: 'ready', status: 'new' }),
      client.ordersCreatedSince(siteId, ago(t.exportFailed.lookbackDays * DAY), { exportStatus: 'failed' }),
      t.exportedNotShipped.enabled
        ? client.ordersCreatedSince(siteId, ago(t.exportedNotShipped.lookbackDays * DAY), {
            exportStatus: 'exported',
            shippingStatus: 'not_shipped',
            status: 'new',
          })
        : Promise.resolve([]),
    ]);
    sites[siteId] = {
      recent: recent.map((o) => redact(o) as Order),
      readyForExport: ready.map(slim),
      exportFailed: failed.map(slim),
      exportedNotShipped: late.map(slim),
    };
  }
  return { takenAt: now.toISOString(), seconds: Math.round((Date.now() - started) / 1000), sites };
}

export function writeSnapshot(snapshot: Snapshot) {
  mkdirSync(path.dirname(SNAPSHOT_FILE), { recursive: true });
  const tmp = `${SNAPSHOT_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(snapshot));
  renameSync(tmp, SNAPSHOT_FILE);
}

export function readSnapshot(): Snapshot | null {
  if (!existsSync(SNAPSHOT_FILE)) return null;
  try {
    return JSON.parse(readFileSync(SNAPSHOT_FILE, 'utf8')) as Snapshot;
  } catch {
    return null;
  }
}
