import type { SiteSnapshot } from '../monitor/snapshot.ts';
import type { Order } from '../scapi/types.ts';

/** One site's order sets for this run, read from the snapshot (no SCAPI calls). */
export class SiteData {
  constructor(
    readonly siteId: string,
    private readonly snap: SiteSnapshot,
  ) {}

  recent(): Promise<Order[]> {
    return Promise.resolve(this.snap.recent);
  }

  readyForExport(): Promise<Order[]> {
    return Promise.resolve(this.snap.readyForExport);
  }

  exportFailed(): Promise<Order[]> {
    return Promise.resolve(this.snap.exportFailed);
  }

  exportedNotShipped(): Promise<Order[]> {
    return Promise.resolve(this.snap.exportedNotShipped);
  }
}
