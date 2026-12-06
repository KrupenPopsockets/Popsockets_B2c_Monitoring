// PopPulse dashboard.  npm run dashboard  →  http://localhost:8080
//
// Reads what the scheduler writes (state/, reports/). The only SCAPI calls are single-order
// lookups (read-only). The only thing it changes is the findings tracker.
// The only customer data it shows is the email of $0 orders, looked up live and kept in memory.
// Not meant to be exposed beyond your machine without a login in front.
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { thresholds } from '../../config/thresholds.ts';
import { cleanErrorMessage } from '../alerts/alert-reporter.ts';
import { loadState } from '../alerts/state.ts';
import { loadBaseline } from '../baseline.ts';
import { configuredSiteIds, loadScapiConfig, PROJECT_ROOT } from '../config.ts';
import { HISTORY_DAYS, METRICS_FILE, readJsonl, RUNS_FILE, type MetricsRecord } from '../monitor/metrics.ts';
import { readSnapshot } from '../monitor/snapshot.ts';
import { describeOrder } from '../orders/describe.ts';
import { loadZeroOrders, ZERO_ORDERS_KEEP_DAYS, type ZeroOrder } from '../orders/zero.ts';
import { ScapiError, ScapiOrdersClient } from '../scapi/client.ts';
import {
  STOREFRONT_ALERT_FILE,
  STOREFRONT_DIR_OUT,
  STOREFRONT_HEARTBEAT_FILE,
  STOREFRONT_RUNS_FILE,
  STOREFRONT_STATE_FILE,
  stepTimesReliable,
  type StorefrontRun,
  type StorefrontState,
} from '../storefront/results.ts';
import { createFinding, loadFindings, updateFinding } from './findings.ts';

const PORT = Number(process.env.DASHBOARD_PORT ?? 8080);
const HOST = process.env.DASHBOARD_HOST ?? '127.0.0.1';
const PUBLIC_DIR = path.join(import.meta.dirname, 'public');
const STATE_FILE = path.join(PROJECT_ROOT, 'state', 'alert-state.json');
const HEARTBEAT_FILE = path.join(PROJECT_ROOT, 'state', 'heartbeat.json');
const LAST_RUN_FILE = path.join(PROJECT_ROOT, 'reports', 'last-run.json');
const MONITOR_PROJECTS = new Set(['scapi-health', 'monitor']);

let scapi: ScapiOrdersClient | null = null;
const client = () => (scapi ??= new ScapiOrdersClient(loadScapiConfig()));

const readJson = <T>(file: string): T | null => {
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as T) : null;
  } catch {
    return null;
  }
};

// ---------- data for the page ----------

interface CheckView {
  key: string;
  title: string;
  project: string;
  severity: 'critical' | 'warning';
  status: 'passed' | 'failed' | 'skipped';
  message: string;
}

interface JsonSuite {
  title: string;
  specs?: Array<{
    title: string;
    tags?: string[];
    tests?: Array<{
      projectName: string;
      status: string;
      annotations?: Array<{ type: string; description?: string }>;
      results?: Array<{ status: string; error?: { message?: string } }>;
    }>;
  }>;
  suites?: JsonSuite[];
}

function lastRunChecks(): { checks: CheckView[]; startedAt: string | null } {
  const report = readJson<{ suites?: JsonSuite[]; stats?: { startTime?: string } }>(LAST_RUN_FILE);
  if (!report) return { checks: [], startedAt: null };
  const checks: CheckView[] = [];
  const walk = (suites: JsonSuite[], trail: string[]) => {
    for (const s of suites) {
      const here = s.title.endsWith('.ts') ? trail : [...trail, s.title];
      for (const spec of s.specs ?? []) {
        for (const t of spec.tests ?? []) {
          if (!MONITOR_PROJECTS.has(t.projectName)) continue;
          const title = [...here, spec.title].join(' › ');
          const last = t.results?.at(-1);
          const status = t.status === 'skipped' ? 'skipped' : t.status === 'unexpected' ? 'failed' : 'passed';
          const skipReason = t.annotations?.find((a) => a.type === 'skip')?.description ?? '';
          checks.push({
            key: `${t.projectName}:${title}`,
            title,
            project: t.projectName,
            severity: spec.tags?.includes('critical') || spec.tags?.includes('@critical') ? 'critical' : 'warning',
            status,
            message: status === 'failed' ? cleanErrorMessage(last?.error?.message) : status === 'skipped' ? skipReason : '',
          });
        }
      }
      walk(s.suites ?? [], here);
    }
  };
  walk(report.suites ?? [], []);
  return { checks, startedAt: report.stats?.startTime ?? null };
}

function health() {
  const intervalMin = Number(process.env.MONITOR_INTERVAL_MINUTES ?? 5);
  const runs = readJsonl<{ at: string; ok: boolean; seconds: number }>(RUNS_FILE);
  const now = Date.now();
  const dayAgo = now - 86_400_000;
  const last24 = runs.filter((r) => Date.parse(r.at) >= dayAgo);
  const firstAt = runs.length ? Date.parse(runs[0]!.at) : now;
  const expected = Math.floor((now - Math.max(dayAgo, firstAt)) / (intervalMin * 60_000));
  // A gap = more than two intervals without a run (Mac asleep, Docker stopped, …).
  const gaps: Array<{ from: string; to: string | null; minutes: number }> = [];
  const limit = 2 * intervalMin * 60_000;
  for (let i = 1; i < runs.length; i++) {
    const a = Date.parse(runs[i - 1]!.at);
    const b = Date.parse(runs[i]!.at);
    if (b - a > limit) gaps.push({ from: runs[i - 1]!.at, to: runs[i]!.at, minutes: Math.round((b - a) / 60_000) });
  }
  const lastAt = runs.at(-1)?.at ?? null;
  if (lastAt && now - Date.parse(lastAt) > limit) gaps.push({ from: lastAt, to: null, minutes: Math.round((now - Date.parse(lastAt)) / 60_000) });
  return {
    intervalMin,
    lastRunAt: lastAt,
    lastRunOk: runs.at(-1)?.ok ?? null,
    lastRunSeconds: runs.at(-1)?.seconds ?? null,
    runs24h: last24.length,
    broken24h: last24.filter((r) => !r.ok).length,
    expected24h: Math.max(expected, last24.length),
    gaps: gaps.reverse().slice(0, 20),
    heartbeat: readJson(HEARTBEAT_FILE),
  };
}

// ---------- storefront journeys ----------

const SF_FAILURES_DIR = path.join(STOREFRONT_DIR_OUT, 'failures');
const SF_RECENT = 8;

function storefrontSummary() {
  const runs = readJsonl<StorefrontRun>(STOREFRONT_RUNS_FILE);
  const heartbeat = readJson<{ lastRunAt: string; lastOk: boolean; intervalMin: number; shop?: string }>(STOREFRONT_HEARTBEAT_FILE);
  const state = readJson<StorefrontState>(STOREFRONT_STATE_FILE);
  const intervalMin = heartbeat?.intervalMin ?? Number(process.env.STOREFRONT_INTERVAL_MINUTES ?? 15);
  const last = runs.at(-1) ?? null;
  const dayAgo = Date.now() - 86_400_000;
  const keys = [...new Set(runs.flatMap((r) => r.journeys.map((j) => j.key)))];
  const journeys = keys.map((key) => {
    const mine = runs.flatMap((r) => r.journeys.filter((j) => j.key === key).map((j) => ({ ...j, at: r.at })));
    const day = mine.filter((j) => Date.parse(j.at) >= dayAgo);
    const latest = mine.at(-1)!;
    return {
      key,
      name: latest.name,
      latest,
      consecutiveFails: state?.consecutiveFails[key] ?? 0,
      day: { runs: day.length, failed: day.filter((j) => j.status === 'failed').length, flaky: day.filter((j) => j.status === 'flaky').length },
      recent: mine.slice(-SF_RECENT).reverse(),
    };
  });
  return {
    shop: heartbeat?.shop ?? null,
    intervalMin,
    lastRunAt: last?.at ?? null,
    lastRunOk: last?.ok ?? null,
    lastRunProblem: last?.problem ?? null,
    stale: !last || Date.now() - Date.parse(last.at) > 3 * intervalMin * 60_000,
    runs24h: runs.filter((r) => Date.parse(r.at) >= dayAgo).length,
    journeys,
  };
}

/** Order checks whose failure means fewer orders are coming in. */
const ORDER_FLOW_CHECKS = /orders are arriving|abnormally low|payment method is taking orders/i;

/** One sentence combining the browser checks and the order checks (see docs/TECHNICAL.md). */
function verdict(checks: CheckView[], sf: ReturnType<typeof storefrontSummary>, openKeys: Set<string>) {
  const ordersBad = checks.filter((c) => c.status === 'failed' && ORDER_FLOW_CHECKS.test(c.title)).map((c) => c.title);
  const siteFailing = openKeys.has('storefront:known-product');
  const journeyFailing = openKeys.has('storefront:shopper-journey');
  if (sf.stale) {
    return ordersBad.length
      ? { level: 'critical', text: 'Orders have dropped. The browser check is not running, so it cannot say whether the shop itself works.' }
      : { level: 'muted', text: 'Browser check not running: only the order checks are judging the shop.' };
  }
  if (siteFailing && ordersBad.length) return { level: 'critical', text: 'Shop looks down: the known product cannot reach checkout, and orders have dropped.' };
  if (ordersBad.length) return { level: 'critical', text: 'The shop works up to checkout, but orders have dropped: look at payment and order creation (Adyen, PayPal, Global-e).' };
  if (siteFailing) return { level: 'warning', text: 'The known product cannot reach checkout, but orders are normal: likely one page or the check itself. Look at the screenshot.' };
  if (journeyFailing) return { level: 'warning', text: 'A random product journey keeps failing while the known product works: likely a problem with that product or category.' };
  return { level: 'good', text: 'Shop and orders both look healthy.' };
}

/** Journey durations: every run for 24 h; hourly averages for longer ranges. Failed runs are kept as points. */
function storefrontHistory(range: string) {
  const days = range === '24h' ? 1 : Math.min(HISTORY_DAYS, Math.max(1, parseInt(range, 10) || 1));
  const cutoff = Date.now() - days * 86_400_000;
  const runs = readJsonl<StorefrontRun>(STOREFRONT_RUNS_FILE).filter((r) => Date.parse(r.at) >= cutoff);
  // journey → time bucket → durations of passing runs + count of failed ones
  const buckets: Record<string, { name: string; at: Map<string, { seconds: number[]; failed: number }> }> = {};
  const steps: Record<string, Record<string, number[]>> = {};
  for (const r of runs) {
    for (const j of r.journeys) {
      if (j.status === 'skipped') continue;
      const at = days === 1 ? r.at : r.at.slice(0, 13) + ':00:00.000Z';
      const journey = (buckets[j.key] ??= { name: j.name, at: new Map() });
      const b = journey.at.get(at) ?? { seconds: [], failed: 0 };
      if (j.status === 'failed') b.failed++;
      else {
        b.seconds.push(j.seconds);
        if (stepTimesReliable(j)) for (const st of j.steps) ((steps[j.key] ??= {})[st.title] ??= []).push(st.seconds);
      }
      journey.at.set(at, b);
    }
  }
  const avg = (xs: number[]) => (xs.length ? +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(1) : null);
  const series = Object.fromEntries(
    Object.entries(buckets).map(([key, j]) => [
      key,
      { name: j.name, points: [...j.at].map(([at, b]) => ({ at, seconds: avg(b.seconds), failed: b.failed })) },
    ]),
  );
  const median = (xs: number[]) => {
    const a = [...xs].sort((x, y) => x - y);
    return a.length ? a[Math.floor(a.length / 2)]! : null;
  };
  const stepMedians = Object.fromEntries(
    Object.entries(steps).map(([k, byStep]) => [k, Object.entries(byStep).map(([title, xs]) => ({ title, median: median(xs), max: Math.max(...xs), runs: xs.length }))]),
  );
  return { range: days === 1 ? '24h' : `${days}d`, series, stepMedians };
}

function overview() {
  const { checks, startedAt } = lastRunChecks();
  const findings = loadFindings();
  const alerts = { ...loadState(STATE_FILE), ...loadState(STOREFRONT_ALERT_FILE) };
  const storefront = storefrontSummary();
  const openIssues = Object.entries(alerts).map(([key, a]) => {
    const finding = findings.find((f) => f.checkKey === key && f.status !== 'fixed');
    return { key, ...a, finding: finding ? { id: finding.id, title: finding.title, status: finding.status, note: finding.note } : null };
  });
  const metrics = readJsonl<MetricsRecord>(METRICS_FILE).at(-1) ?? null;
  const snapshot = readSnapshot();
  const baseline = loadBaseline();
  return {
    now: new Date().toISOString(),
    sites: configuredSiteIds(),
    health: health(),
    lastRun: { startedAt, snapshotAt: snapshot?.takenAt ?? null, snapshotSeconds: snapshot?.seconds ?? null },
    checks,
    openIssues,
    storefront,
    verdict: verdict(checks, storefront, new Set(Object.keys(alerts))),
    metrics,
    findings,
    baseline: baseline
      ? {
          generatedAt: baseline.generatedAt,
          days: baseline.days,
          learned: baseline.learned
            ? { weeks: baseline.learned.weeks, hours: Math.min(...Object.values(baseline.sites).map((s) => s.learnedHours ?? 0)) }
            : null,
        }
      : null,
    limits: {
      flowWindowMinutes: thresholds.orderFlow.windowMinutes,
      paymentWindowMinutes: thresholds.paymentMix.windowMinutes,
      readyMaxMinutes: thresholds.readyForExport.maxMinutes,
      shipMaxDays: thresholds.exportedNotShipped.maxDays,
    },
  };
}

/** Order-flow series: every run for 24 h; hourly averages for longer ranges (up to HISTORY_DAYS). */
function history(range: string) {
  const days = range === '24h' ? 1 : Math.min(HISTORY_DAYS, Math.max(1, parseInt(range, 10) || 1));
  const cutoff = Date.now() - days * 86_400_000;
  const rows = readJsonl<MetricsRecord>(METRICS_FILE).filter((r) => Date.parse(r.at) >= cutoff);
  const sites: Record<string, Array<{ at: string; actual: number; expected: number | null }>> = {};
  for (const siteId of configuredSiteIds()) {
    const points = rows
      .filter((r) => r.sites[siteId])
      .map((r) => ({ at: r.at, actual: r.sites[siteId]!.flowActual, expected: r.sites[siteId]!.flowExpected }));
    if (days === 1) {
      sites[siteId] = points;
      continue;
    }
    const buckets = new Map<string, { actual: number[]; expected: number[] }>();
    for (const p of points) {
      const hour = p.at.slice(0, 13) + ':00:00.000Z';
      const b = buckets.get(hour) ?? { actual: [], expected: [] };
      b.actual.push(p.actual);
      if (p.expected !== null) b.expected.push(p.expected);
      buckets.set(hour, b);
    }
    const avg = (xs: number[]) => (xs.length ? +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(1) : null);
    sites[siteId] = [...buckets].map(([at, b]) => ({ at, actual: avg(b.actual) ?? 0, expected: avg(b.expected) }));
  }
  return { range: days === 1 ? '24h' : `${days}d`, sites };
}

// ---------- HTTP ----------

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 50_000) throw new Error('body too large');
  }
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

// ---------- $0 orders ----------

/**
 * Live details per $0 order, looked up from SCAPI (read-only) and kept in this process's memory only:
 * the email is never written to disk or logged. Refreshed after LIVE_TTL_MS, so an order cancelled
 * later drops off the list.
 */
const liveCache = new Map<string, { email: string | null; registered: boolean; status: string | null; at: number }>();
const LIVE_TTL_MS = 30 * 60_000;
/** Lookups per request, so a burst of $0 orders can't flood SCAPI. The page asks again for the rest. */
const MAX_LOOKUPS = 25;
const isCancelled = (status: string | null | undefined) => status === 'cancelled';

export type ZeroSource = 'storefront' | 'tiktok';

/**
 * $0 orders of the last ZERO_ORDERS_KEEP_DAYS days, newest first. Cancelled orders are left out
 * (by the saved status, and by the live status once looked up).
 * @param source - 'storefront': orders created by the storefront. 'tiktok': orders imported from
 *   TikTok (and any other non-storefront source); these are $0 in SFCC because TikTok takes the payment.
 */
async function zeroOrders(source: ZeroSource) {
  const days = ZERO_ORDERS_KEEP_DAYS;
  const cutoff = Date.now() - days * 86_400_000;
  const key = (z: ZeroOrder) => `${z.siteId}/${z.orderNo}`;
  const fresh = (z: ZeroOrder) => {
    const live = liveCache.get(key(z));
    return live && Date.now() - live.at < LIVE_TTL_MS ? live : null;
  };
  const storefront = new Set(thresholds.orderFlow.createdBy);
  const isStorefront = (z: ZeroOrder) => !storefront.size || storefront.has(z.createdBy ?? '');
  const inSource = (z: ZeroOrder) => (source === 'storefront' ? isStorefront(z) : !isStorefront(z));
  const notCancelled = (z: ZeroOrder) => !isCancelled(liveCache.get(key(z))?.status ?? z.status);

  const inPeriod = loadZeroOrders().filter((z) => Date.parse(z.createdAt) >= cutoff);
  const queue = inPeriod.filter(notCancelled).filter(inSource).filter((z) => !fresh(z)).slice(0, MAX_LOOKUPS);
  let lookupError: string | null = null;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let z = queue.shift(); z; z = queue.shift()) {
        try {
          const order = await client().getOrder(z.siteId, z.orderNo);
          liveCache.set(key(z), {
            email: order.customerInfo?.email ?? null,
            registered: !!order.customerInfo?.customerNo,
            status: order.status ?? null,
            at: Date.now(),
          });
        } catch (err) {
          if (err instanceof ScapiError && err.status === 404) liveCache.set(key(z), { email: null, registered: false, status: null, at: Date.now() });
          else lookupError ??= cleanErrorMessage((err as Error).message);
        }
      }
    }),
  );

  const shown = inPeriod.filter(notCancelled);
  const list = shown.filter(inSource);
  return {
    days,
    source,
    counts: { storefront: shown.filter(isStorefront).length, tiktok: shown.filter((z) => !isStorefront(z)).length },
    cancelledHidden: inPeriod.filter(inSource).length - list.length,
    lookupError,
    orders: list.map((z) => {
      const live = liveCache.get(key(z));
      return { ...z, status: live?.status ?? z.status, email: live?.email ?? null, registered: live?.registered ?? null, emailLoaded: !!live };
    }),
  };
}

/** Writes must come from this page: JSON body and, when the browser sends one, a same-host Origin. */
function sameOrigin(req: IncomingMessage): boolean {
  if (!(req.headers['content-type'] ?? '').includes('application/json')) return false;
  const origin = req.headers.origin;
  return !origin || new URL(origin).host === req.headers.host;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const p = url.pathname;
  try {
    if (req.method === 'GET' && p === '/api/overview') return send(res, 200, overview());
    if (req.method === 'GET' && p === '/api/history') return send(res, 200, history(url.searchParams.get('range') ?? '24h'));
    if (req.method === 'GET' && p === '/api/storefront/history') return send(res, 200, storefrontHistory(url.searchParams.get('range') ?? '24h'));
    if (req.method === 'GET' && p === '/api/zero-orders') {
      return send(res, 200, await zeroOrders(url.searchParams.get('source') === 'tiktok' ? 'tiktok' : 'storefront'));
    }

    // Screenshot / trace of a failed storefront journey (folder names are written by the scheduler).
    const fileMatch = p.match(/^\/storefront-files\/([A-Za-z0-9-]{1,120})\/(screenshot\.png|trace\.zip)$/);
    if (req.method === 'GET' && fileMatch) {
      const file = path.join(SF_FAILURES_DIR, fileMatch[1]!, fileMatch[2]!);
      if (!existsSync(file)) return send(res, 404, { error: 'not found' });
      const png = fileMatch[2] === 'screenshot.png';
      res.writeHead(200, {
        'Content-Type': png ? 'image/png' : 'application/zip',
        'Cache-Control': 'private, max-age=86400',
        ...(png ? {} : { 'Content-Disposition': `attachment; filename="${fileMatch[1]}-trace.zip"` }),
      });
      return res.end(readFileSync(file));
    }

    const orderMatch = p.match(/^\/api\/order\/([A-Za-z0-9_-]{1,50})$/);
    if (req.method === 'GET' && orderMatch) {
      const siteId = url.searchParams.get('site') ?? configuredSiteIds()[0]!;
      try {
        const order = await client().getOrder(siteId, orderMatch[1]!);
        return send(res, 200, describeOrder(order, new Date(), thresholds));
      } catch (err) {
        const status = err instanceof ScapiError && err.status === 404 ? 404 : 502;
        return send(res, status, { error: status === 404 ? `Order ${orderMatch[1]} not found on ${siteId}` : (err as Error).message });
      }
    }

    if (p === '/api/findings' && req.method === 'POST') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'forbidden' });
      return send(res, 201, createFinding(await readBody(req)));
    }
    const findingMatch = p.match(/^\/api\/findings\/([0-9a-f-]{36})$/);
    if (findingMatch && req.method === 'PATCH') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'forbidden' });
      return send(res, 200, updateFinding(findingMatch[1]!, await readBody(req)));
    }

    if (req.method === 'GET') {
      const file = path.join(PUBLIC_DIR, p === '/' ? 'index.html' : path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
      if (file.startsWith(PUBLIC_DIR) && existsSync(file)) {
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
        return res.end(readFileSync(file));
      }
    }
    send(res, 404, { error: 'not found' });
  } catch (err) {
    send(res, 400, { error: (err as Error).message });
  }
});

server.listen(PORT, HOST, () => console.log(`PopPulse dashboard: http://localhost:${PORT}  (listening on ${HOST})`));
for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => server.close(() => process.exit(0)));
