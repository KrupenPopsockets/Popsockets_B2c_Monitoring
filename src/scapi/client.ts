import { randomUUID } from 'node:crypto';
import type { ScapiConfig } from '../config.ts';
import type { ExportStatus, Order, OrdersPage, PaymentStatus, ShippingStatus, ConfirmationStatus } from './types.ts';

const TOKEN_URL = 'https://account.demandware.com/dwsso/oauth2/access_token';
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_PAGE_SIZE = 200; // SCAPI maximum for getOrders
const MAX_ATTEMPTS = 4;
/** SCAPI rejects a search when offset + limit > 10000, so one search returns at most 10000 orders. */
const MAX_RESULT_WINDOW = 10_000;
const DAY_MS = 86_400_000;

/** Filters accepted by GET /checkout/orders/v1/organizations/{org}/orders. */
export interface OrderFilter {
  /** SCAPI only accepts 'new', 'completed', 'cancelled' here (up to two, comma-separated). */
  status?: string;
  exportStatus?: ExportStatus | string;
  paymentStatus?: PaymentStatus | string;
  shippingStatus?: ShippingStatus | string;
  confirmationStatus?: ConfirmationStatus;
  externalStatus?: string;
  /** Sent as a UTC date (YYYY-MM-DD). Exact-time filtering is done client-side. */
  creationDateFrom?: Date;
  /** Exclusive: orders created before this UTC date. */
  creationDateTo?: Date;
  lastModifiedDateFrom?: Date;
  sortBy?: 'creation_date' | 'last_modified_date';
  sortOrder?: 'asc' | 'desc';
}

export interface ListOptions {
  /** Hard cap on orders fetched, protects the API quota. */
  maxOrders?: number;
  /** Stop paging once this returns true for an order (results are sorted, so later pages only get worse). */
  stopWhen?: (order: Order) => boolean;
  /** Called after each page with the running total, for progress output. */
  onProgress?: (fetched: number) => void;
}

export interface ListResult {
  orders: Order[];
  /** True when SCAPI's 10000-result window cut the search short. */
  truncated: boolean;
}

export class ScapiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly correlationId?: string,
  ) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const dateOnly = (d: Date) => d.toISOString().slice(0, 10);

async function bodySnippet(res: Response): Promise<string> {
  try {
    return (await res.text()).replace(/\s+/g, ' ').slice(0, 300);
  } catch {
    return '';
  }
}

/** Read-only client for the SCAPI Orders admin API. */
export class ScapiOrdersClient {
  private token?: { value: string; expiresAt: number };
  private readonly baseUrl: string;

  constructor(private readonly cfg: ScapiConfig) {
    this.baseUrl = `https://${cfg.shortCode}.api.commercecloud.salesforce.com/checkout/orders/v1/organizations/${cfg.organizationId}`;
  }

  get siteIds(): string[] {
    return this.cfg.siteIds;
  }

  async getToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.token && Date.now() < this.token.expiresAt - 60_000) return this.token.value;

    const basic = Buffer.from(`${this.cfg.clientId}:${this.cfg.clientSecret}`).toString('base64');
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', scope: this.cfg.scope }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new ScapiError(`Account Manager token request failed: HTTP ${res.status} ${await bodySnippet(res)}`, res.status);
    }
    const json = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!json.access_token) throw new ScapiError('Account Manager returned no access_token');
    this.token = { value: json.access_token, expiresAt: Date.now() + (json.expires_in ?? 1800) * 1000 };
    return this.token.value;
  }

  private async get<T>(pathname: string, query: Record<string, string | number | undefined>): Promise<T> {
    const url = new URL(this.baseUrl + pathname);
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '') url.searchParams.set(k, String(v));

    let refreshedToken = false;
    for (let attempt = 1; ; attempt++) {
      const correlationId = `order-monitor-${randomUUID()}`;
      let res: Response;
      try {
        res = await fetch(url, {
          headers: { Authorization: `Bearer ${await this.getToken()}`, 'correlation-id': correlationId },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (err) {
        if (attempt >= MAX_ATTEMPTS) throw new ScapiError(`GET ${url.pathname} failed: ${(err as Error).message}`);
        await sleep(1000 * 2 ** attempt);
        continue;
      }

      if (res.ok) return (await res.json()) as T;

      if (res.status === 401 && !refreshedToken) {
        refreshedToken = true;
        await this.getToken(true);
        continue;
      }
      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && attempt < MAX_ATTEMPTS) {
        const retryAfter = Number(res.headers.get('retry-after'));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt);
        continue;
      }
      throw new ScapiError(
        `GET ${url.pathname}${url.search} → HTTP ${res.status} ${await bodySnippet(res)} (correlation-id ${correlationId})`,
        res.status,
        correlationId,
      );
    }
  }

  async getOrdersPage(siteId: string, filter: OrderFilter, offset = 0, limit = MAX_PAGE_SIZE): Promise<OrdersPage> {
    return this.get<OrdersPage>('/orders', {
      siteId,
      status: filter.status,
      exportStatus: filter.exportStatus,
      paymentStatus: filter.paymentStatus,
      shippingStatus: filter.shippingStatus,
      confirmationStatus: filter.confirmationStatus,
      externalStatus: filter.externalStatus,
      creationDateFrom: filter.creationDateFrom && dateOnly(filter.creationDateFrom),
      creationDateTo: filter.creationDateTo && dateOnly(filter.creationDateTo),
      lastModifiedDateFrom: filter.lastModifiedDateFrom && dateOnly(filter.lastModifiedDateFrom),
      sortBy: filter.sortBy,
      sortOrder: filter.sortOrder,
      offset,
      limit,
    });
  }

  /**
   * Pages through one search, de-duplicating by orderNo (new orders shift offsets while paging).
   * Stops at SCAPI's 10000-result window and reports it as `truncated`.
   */
  async listOrders(siteId: string, filter: OrderFilter, opts: ListOptions = {}): Promise<ListResult> {
    const maxOrders = opts.maxOrders ?? 5000;
    const seen = new Map<string, Order>();
    for (let offset = 0; seen.size < maxOrders; offset += MAX_PAGE_SIZE) {
      if (offset + MAX_PAGE_SIZE > MAX_RESULT_WINDOW) return { orders: [...seen.values()], truncated: true };
      const page = await this.getOrdersPage(siteId, filter, offset);
      const data = page.data ?? [];
      let stop = false;
      for (const order of data) {
        if (opts.stopWhen?.(order)) {
          stop = true;
          break;
        }
        seen.set(order.orderNo, order);
      }
      opts.onProgress?.(seen.size);
      if (stop || data.length < MAX_PAGE_SIZE) break;
    }
    return { orders: [...seen.values()], truncated: false };
  }

  /**
   * Orders created at or after `since`, newest first. When there are more than one search can
   * return (10000), the rest is fetched one UTC day at a time.
   */
  async ordersCreatedSince(
    siteId: string,
    since: Date,
    extra: OrderFilter = {},
    opts: { maxOrders?: number; onProgress?: (fetched: number) => void } = {},
  ): Promise<Order[]> {
    const maxOrders = opts.maxOrders ?? 5000;
    const sinceMs = since.getTime();
    const base: OrderFilter = { ...extra, sortBy: 'creation_date', sortOrder: 'desc' };
    const stopWhen = (o: Order) => createdAt(o) < sinceMs;
    const inRange = (orders: Order[]) => orders.filter((o) => createdAt(o) >= sinceMs);

    const first = await this.listOrders(siteId, { ...base, creationDateFrom: since }, { maxOrders, stopWhen, onProgress: opts.onProgress });
    if (!first.truncated) return inRange(first.orders);

    // The first search covered the newest orders down to its oldest one; continue day by day from that day.
    const all = new Map(first.orders.map((o) => [o.orderNo, o]));
    const oldest = first.orders.reduce((min, o) => Math.min(min, createdAt(o)), Infinity);
    const firstDay = Math.floor(sinceMs / DAY_MS) * DAY_MS;
    for (let day = Math.floor(oldest / DAY_MS) * DAY_MS; day >= firstDay && all.size < maxOrders; day -= DAY_MS) {
      const before = all.size;
      const r = await this.listOrders(
        siteId,
        { ...base, creationDateFrom: new Date(day), creationDateTo: new Date(day + DAY_MS) },
        { maxOrders: maxOrders - before, stopWhen, onProgress: (n) => opts.onProgress?.(before + n) },
      );
      for (const o of r.orders) all.set(o.orderNo, o);
      if (r.truncated) {
        console.warn(`  ${siteId}: more than ${MAX_RESULT_WINDOW} orders on ${dateOnly(new Date(day))}; that day is incomplete.`);
      }
    }
    return inRange([...all.values()]).sort((a, b) => createdAt(b) - createdAt(a));
  }

  async getOrder(siteId: string, orderNo: string): Promise<Order> {
    return this.get<Order>(`/orders/${encodeURIComponent(orderNo)}`, { siteId });
  }
}

export function createdAt(order: Order): number {
  return Date.parse(order.creationDate ?? order.placeDate ?? '') || 0;
}
