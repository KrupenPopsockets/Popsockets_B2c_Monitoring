// Phase 0: read-only profile of recent production orders.
//
//   npm run discover                    # last 14 days, every site in SCAPI_SITE_IDS
//   npm run discover -- --days 7 --site AMER --samples 5
//
// Writes (aggregates only, no customer data):
//   reports/discovery-<date>.md    human-readable report
//   reports/discovery-<date>.json  same data, machine-readable
//   config/baseline.json           order-volume and payment-mix baseline the checks use
//   reports/samples/<orderNo>.json (only with --samples N) full orders with personal data redacted
//   reports/cache/orders-<site>.jsonl.gz  every fetched order, redacted, so the report can be rebuilt
//
// Rebuild the report and baseline from the last fetch without calling SCAPI (seconds, not ~30 min):
//   npm run discover -- --from-cache
import { createReadStream, createWriteStream, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { createGunzip, createGzip } from 'node:zlib';
import { thresholds } from '../config/thresholds.ts';
import { BASELINE_FILE, type Baseline, type SiteBaseline } from '../src/baseline.ts';
import { findDataProblems, flowOrders, paymentMethods } from '../src/checks/rules.ts';
import { configuredSiteIds, loadScapiConfig, PROJECT_ROOT } from '../src/config.ts';
import { redact } from '../src/redact.ts';
import { createdAt, ScapiOrdersClient } from '../src/scapi/client.ts';
import type { Order } from '../src/scapi/types.ts';

const { values: args } = parseArgs({
  options: {
    days: { type: 'string', default: '14' },
    site: { type: 'string' },
    max: { type: 'string', default: '60000' },
    samples: { type: 'string', default: '0' },
    'from-cache': { type: 'boolean', default: false },
  },
});

const DAY = 86_400_000;
let days = Number(args.days);
let now = new Date();
const reportsDir = path.join(PROJECT_ROOT, 'reports');
const cacheDir = path.join(reportsDir, 'cache');
const cacheFile = (siteId: string) => path.join(cacheDir, `orders-${siteId}.jsonl.gz`);

/** First line: {meta}. Then one redacted order per line. */
async function writeCache(siteId: string, orders: Order[]) {
  mkdirSync(cacheDir, { recursive: true });
  const gz = createGzip();
  const done = new Promise<void>((resolve, reject) => gz.pipe(createWriteStream(cacheFile(siteId))).on('finish', resolve).on('error', reject));
  gz.write(JSON.stringify({ meta: { siteId, fetchedAt: now.toISOString(), days } }) + '\n');
  for (const o of orders) gz.write(JSON.stringify(redact(o)) + '\n');
  gz.end();
  await done;
}

async function readCache(siteId: string): Promise<{ orders: Order[]; fetchedAt: string; days: number }> {
  const file = cacheFile(siteId);
  if (!existsSync(file)) throw new Error(`No cache for ${siteId} at ${file}. Run without --from-cache first.`);
  const lines = createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity });
  const orders: Order[] = [];
  let meta = { fetchedAt: '', days: 0 };
  for await (const line of lines) {
    if (!line) continue;
    const row = JSON.parse(line);
    if (row.meta) meta = row.meta;
    else orders.push(row as Order);
  }
  return { orders, ...meta };
}

const inc = (m: Map<string, number>, k: string, n = 1) => m.set(k, (m.get(k) ?? 0) + n);
const sorted = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1]);
const pct = (n: number, total: number) => (total ? `${((100 * n) / total).toFixed(1)}%` : '-');

function percentiles(values: number[]) {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const at = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
  return { n: s.length, p50: at(0.5), p90: at(0.9), p99: at(0.99), max: s[s.length - 1]! };
}

const fmtMinutes = (m: number) => (m >= 2880 ? `${(m / 1440).toFixed(1)} d` : m >= 120 ? `${(m / 60).toFixed(1)} h` : `${m.toFixed(0)} min`);

/** c_* keys found on the order, its payment instruments and transactions. */
function customKeys(order: Order): string[] {
  const keys = new Set<string>();
  const add = (obj: Record<string, unknown> | undefined, prefix: string) => {
    for (const [k, v] of Object.entries(obj ?? {})) if (k.startsWith('c_') && v !== null && v !== '') keys.add(prefix + k);
  };
  add(order, '');
  for (const pi of order.paymentInstruments ?? []) {
    add(pi, 'paymentInstrument.');
    add(pi.paymentTransaction, 'paymentTransaction.');
  }
  for (const s of order.shipments ?? []) add(s, 'shipment.');
  return [...keys];
}

function profileSite(siteId: string, orders: Order[]) {
  const total = orders.length;
  const statusCombos = new Map<string, number>();
  const comboSamples = new Map<string, string[]>();
  const byField = { status: new Map<string, number>(), exportStatus: new Map<string, number>(), paymentStatus: new Map<string, number>(), shippingStatus: new Map<string, number>(), confirmationStatus: new Map<string, number>(), channelType: new Map<string, number>(), createdBy: new Map<string, number>(), currency: new Map<string, number>(), customerLocale: new Map<string, number>() };
  const methods = new Map<string, number>();
  const methodCombos = new Map<string, number>();
  const cardTypes = new Map<string, number>();
  const shippingMethods = new Map<string, number>();
  const customAll = new Map<string, number>();
  const customByMethod = new Map<string, Map<string, number>>();
  const fraud = new Map<string, number>();
  const dataProblems = new Map<string, number>();
  const problemsByMethod = new Map<string, number>();
  const lastSeen = new Map<string, number>();
  const firstSeen = new Map<string, number>();
  const perDay = new Map<string, number>();
  const hourCounts = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
  const flowHourCounts = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
  const isFlow = new Set(flowOrders(orders, thresholds).map((o) => o.orderNo));
  const ages: Record<string, number[]> = { 'status=created': [], 'exportStatus=not_exported (placed)': [], 'exportStatus=ready': [], 'exported, not shipped': [], 'placed, not_paid': [] };
  const exportedLag: number[] = [];

  for (const o of orders) {
    const combo = `${o.status} | export=${o.exportStatus} | pay=${o.paymentStatus} | ship=${o.shippingStatus} | confirm=${o.confirmationStatus}`;
    inc(statusCombos, combo);
    const samples = comboSamples.get(combo) ?? [];
    if (samples.length < 3) comboSamples.set(combo, [...samples, o.orderNo]);
    for (const f of Object.keys(byField) as (keyof typeof byField)[]) inc(byField[f], String(o[f] ?? '(none)'));

    const pms = paymentMethods(o);
    for (const pm of pms) inc(methods, pm);
    inc(methodCombos, pms.join(' + ') || '(none)');
    for (const pi of o.paymentInstruments ?? []) {
      if (pi.paymentCard?.cardType) inc(cardTypes, `${pi.paymentMethodId}: ${pi.paymentCard.cardType}`);
      if (pi.fraudDecisions) inc(fraud, `pre=${pi.fraudDecisions.preAuthorization ?? '-'} post=${pi.fraudDecisions.postAuthorization ?? '-'}`);
    }
    for (const s of o.shipments ?? []) inc(shippingMethods, s.shippingMethod?.id ?? '(none)');

    const keys = customKeys(o);
    for (const k of keys) inc(customAll, k);
    for (const pm of pms) {
      const m = customByMethod.get(pm) ?? new Map<string, number>();
      for (const k of keys) inc(m, k);
      customByMethod.set(pm, m);
    }

    const created = createdAt(o);
    const placed = thresholds.placedStatuses.includes(o.status ?? '');
    if (placed) {
      for (const p of findDataProblems(o, thresholds)) {
        const problem = p.replace(/^shipment \S+: /, 'shipment: ').replace(/\(.*\)$/, '').trim();
        inc(dataProblems, problem);
        inc(problemsByMethod, `${pms.join('+') || '(none)'} | ${o.createdBy ?? '-'} | ${problem}`);
      }
    }
    for (const pm of pms) {
      lastSeen.set(pm, Math.max(lastSeen.get(pm) ?? 0, created));
      firstSeen.set(pm, Math.min(firstSeen.get(pm) ?? Infinity, created));
    }

    const d = new Date(created);
    inc(perDay, d.toISOString().slice(0, 10));
    hourCounts[d.getUTCDay()]![d.getUTCHours()]! += 1;
    if (isFlow.has(o.orderNo)) flowHourCounts[d.getUTCDay()]![d.getUTCHours()]! += 1;

    const age = (now.getTime() - created) / 60_000;
    if (o.status === 'created') ages['status=created']!.push(age);
    if (placed && o.exportStatus === 'not_exported') ages['exportStatus=not_exported (placed)']!.push(age);
    if (o.exportStatus === 'ready') ages['exportStatus=ready']!.push(age);
    if (o.exportStatus === 'exported' && o.shippingStatus === 'not_shipped' && placed) ages['exported, not shipped']!.push(age);
    if (placed && o.paymentStatus === 'not_paid') ages['placed, not_paid']!.push(age);
    if (o.exportStatus === 'exported' && o.lastModified) exportedLag.push((Date.parse(o.lastModified) - created) / 60_000);
  }

  // Baseline: average orders per UTC weekday-hour over the hours actually covered.
  const hourSlots = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
  const start = now.getTime() - days * DAY;
  for (let t = Math.ceil(start / 3_600_000) * 3_600_000; t + 3_600_000 <= now.getTime(); t += 3_600_000) {
    const d = new Date(t);
    hourSlots[d.getUTCDay()]![d.getUTCHours()]! += 1;
  }
  const perHour = (counts: number[][]) =>
    counts.map((row, dow) => row.map((c, h) => +(c / Math.max(1, hourSlots[dow]![h]!)).toFixed(2)));
  const baseline: SiteBaseline = {
    ordersPerHour: perHour(flowHourCounts),
    allOrdersPerHour: perHour(hourCounts),
    paymentMethodShare: Object.fromEntries(sorted(methods).map(([k, v]) => [k, +(v / Math.max(1, total)).toFixed(4)])),
    failedShare: +((byField.status.get('failed') ?? 0) / Math.max(1, total)).toFixed(4),
    lastSeenByPaymentMethod: Object.fromEntries([...lastSeen].map(([k, v]) => [k, new Date(v).toISOString()])),
  };
  const paymentMethodTimeline = sorted(methods).map(([pm, n]) => ({
    paymentMethodId: pm,
    orders: n,
    first: new Date(firstSeen.get(pm)!).toISOString(),
    last: new Date(lastSeen.get(pm)!).toISOString(),
    hoursSinceLast: +((now.getTime() - lastSeen.get(pm)!) / 3_600_000).toFixed(1),
  }));

  return {
    siteId,
    total,
    statusCombos: sorted(statusCombos).map(([combo, n]) => ({ combo, n, samples: comboSamples.get(combo) })),
    fields: Object.fromEntries(Object.entries(byField).map(([k, m]) => [k, sorted(m)])),
    paymentMethods: sorted(methods),
    paymentMethodCombos: sorted(methodCombos),
    cardTypes: sorted(cardTypes),
    fraudDecisions: sorted(fraud),
    shippingMethods: sorted(shippingMethods),
    customAttributes: sorted(customAll),
    customAttributesByMethod: Object.fromEntries([...customByMethod].map(([pm, m]) => [pm, sorted(m)])),
    dataProblems: sorted(dataProblems),
    problemsByMethod: sorted(problemsByMethod),
    paymentMethodTimeline,
    flowOrders: isFlow.size,
    perDay: [...perDay.entries()].sort(),
    ages: Object.fromEntries(Object.entries(ages).map(([k, v]) => [k, percentiles(v)])),
    exportedLastModifiedLag: percentiles(exportedLag),
    baseline,
  };
}

type Profile = ReturnType<typeof profileSite>;

function markdown(p: Profile): string {
  const out: string[] = [];
  const table = (head: string[], rows: (string | number)[][]) => {
    out.push(`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`);
    for (const r of rows) out.push(`| ${r.join(' | ')} |`);
    out.push('');
  };
  const methodCount = (pm: string) => p.paymentMethods.find(([k]) => k === pm)?.[1] ?? 0;

  out.push(`## Site ${p.siteId}: ${p.total} orders`, '');
  out.push('### Orders per day', '');
  table(['Day (UTC)', 'Orders'], p.perDay);
  out.push('### Status combinations', '');
  table(['Status combination', 'Orders', 'Share', 'Sample order numbers'], p.statusCombos.map((c) => [c.combo, c.n, pct(c.n, p.total), (c.samples ?? []).join(', ')]));
  for (const [field, rows] of Object.entries(p.fields)) {
    out.push(`### ${field}`, '');
    table(['Value', 'Orders', 'Share'], rows.map(([k, n]) => [k, n, pct(n, p.total)]));
  }
  out.push('### Payment methods', '');
  table(['paymentMethodId', 'Orders', 'Share'], p.paymentMethods.map(([k, n]) => [k, n, pct(n, p.total)]));
  out.push('### First and last order per payment method', '', 'A method whose last order is long ago, while others keep selling, may be broken or switched off.', '');
  table(
    ['paymentMethodId', 'Orders', 'First (UTC)', 'Last (UTC)', 'Hours since last'],
    p.paymentMethodTimeline.map((m) => [m.paymentMethodId, m.orders, m.first.slice(0, 16), m.last.slice(0, 16), m.hoursSinceLast > 24 ? `**${m.hoursSinceLast}**` : m.hoursSinceLast]),
  );
  out.push('### Payment method combinations (split payments)', '');
  table(['Methods', 'Orders'], p.paymentMethodCombos);
  out.push('### Card types', '');
  table(['Method: card type', 'Instruments'], p.cardTypes);
  out.push('### Fraud decisions on payment instruments', '');
  table(['Decision', 'Instruments'], p.fraudDecisions.length ? p.fraudDecisions : [['(none returned)', 0]]);
  out.push('### Shipping methods', '');
  table(['Shipping method', 'Shipments'], p.shippingMethods);
  out.push('### Custom attributes (fill rate)', '', 'Candidates for `requiredOnEveryOrder` / `requiredByPaymentMethod` in config/thresholds.ts: attributes near 100% on placed orders.', '');
  table(['Attribute', 'Orders', 'Fill rate'], p.customAttributes.map(([k, n]) => [k, n, pct(n, p.total)]));
  for (const [pm, rows] of Object.entries(p.customAttributesByMethod)) {
    out.push(`#### Custom attributes on ${pm} orders`, '');
    table(['Attribute', 'Orders', `Fill rate (of ${methodCount(pm)})`], rows.map(([k, n]) => [k, n, pct(n, methodCount(pm))]));
  }
  out.push('### Built-in data checks on placed orders', '', 'A check that fails on many healthy orders should be turned off in config/thresholds.ts.', '');
  table(['Problem', 'Orders'], p.dataProblems.length ? p.dataProblems : [['(none)', 0]]);
  out.push('#### Same, by payment method and creator', '');
  table(['Payment method | created by | problem', 'Orders'], p.problemsByMethod.length ? p.problemsByMethod.map(([k, n]) => [k.replaceAll('|', '/'), n]) : [['(none)', 0]]);
  out.push('### How long orders sit in each state (age of orders currently in it)', '');
  table(['Current state', 'Orders', 'p50', 'p90', 'p99', 'Max'], Object.entries(p.ages).map(([k, s]) => (s ? [k, s.n, fmtMinutes(s.p50), fmtMinutes(s.p90), fmtMinutes(s.p99), fmtMinutes(s.max)] : [k, 0, '-', '-', '-', '-'])));
  const lag = p.exportedLastModifiedLag;
  if (lag) out.push(`Exported orders, creation → last modified (rough proxy for time to export or ship): p50 ${fmtMinutes(lag.p50)}, p90 ${fmtMinutes(lag.p90)}, p99 ${fmtMinutes(lag.p99)}.`, '');
  out.push(`### Busiest hours (UTC, average order-flow orders per hour; ${p.flowOrders} of ${p.total} orders count toward order flow)`, '');
  const peaks = p.baseline.ordersPerHour.flatMap((row, dow) => row.map((v, h) => ({ dow, h, v }))).sort((a, b) => b.v - a.v).slice(0, 10);
  table(['Weekday', 'Hour (UTC)', 'Avg orders'], peaks.map((x) => [['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][x.dow]!, x.h, x.v]));
  return out.join('\n');
}

async function fetchOrders(client: ScapiOrdersClient, siteId: string): Promise<Order[]> {
  const since = new Date(now.getTime() - days * DAY);
  console.log(`Fetching ${siteId} orders since ${since.toISOString()} (200 per request) …`);
  const started = Date.now();
  let lastLog = 0;
  const orders = await client.ordersCreatedSince(siteId, since, {}, {
    maxOrders: Number(args.max),
    onProgress: (n) => {
      if (n - lastLog >= 2000) {
        lastLog = n;
        console.log(`  ${n} orders fetched (${Math.round((Date.now() - started) / 1000)} s)`);
      }
    },
  });
  console.log(`  ${orders.length} orders in range, ${Math.round((Date.now() - started) / 1000)} s`);
  if (orders.length >= Number(args.max)) console.warn(`  Hit --max ${args.max}; older orders were not fetched. Use a smaller --days or bigger --max.`);
  await writeCache(siteId, orders);
  console.log(`  Cached (redacted) to reports/cache/orders-${siteId}.jsonl.gz`);
  return orders;
}

async function main() {
  const fromCache = args['from-cache'];
  const client = fromCache ? null : new ScapiOrdersClient(loadScapiConfig());
  const siteIds = args.site ? [args.site] : configuredSiteIds();
  if (siteIds.length === 0) throw new Error('Missing SCAPI_SITE_IDS, e.g. AMER');
  mkdirSync(reportsDir, { recursive: true });

  const profiles: Profile[] = [];
  for (const siteId of siteIds) {
    let orders: Order[];
    if (client) {
      orders = await fetchOrders(client, siteId);
    } else {
      const cached = await readCache(siteId);
      orders = cached.orders;
      now = new Date(cached.fetchedAt);
      days = cached.days;
      console.log(`Loaded ${orders.length} ${siteId} orders from cache (fetched ${cached.fetchedAt}, ${days} days)`);
    }
    profiles.push(profileSite(siteId, orders));

    const samples = Number(args.samples);
    if (samples > 0) {
      const dir = path.join(reportsDir, 'samples');
      mkdirSync(dir, { recursive: true });
      // One sample per payment method (and status) first, then the newest N orders.
      const picked = new Map<string, Order>();
      const covered = new Set<string>();
      for (const o of orders) {
        const kinds = [...paymentMethods(o).map((pm) => `pm:${pm}`), `status:${o.status}`];
        if (kinds.some((k) => !covered.has(k))) {
          picked.set(o.orderNo, o);
          kinds.forEach((k) => covered.add(k));
        }
      }
      let extra = 0;
      for (const o of orders) {
        if (extra >= samples) break;
        if (!picked.has(o.orderNo)) {
          picked.set(o.orderNo, o);
          extra++;
        }
      }
      for (const o of picked.values()) writeFileSync(path.join(dir, `${o.orderNo}.json`), JSON.stringify(redact(o), null, 2));
      console.log(`  Wrote ${picked.size} redacted sample orders to reports/samples/`);
    }
  }

  const stamp = now.toISOString().slice(0, 10);
  const md = [`# SFCC production order discovery`, '', `Generated ${now.toISOString()} for the last ${days} days. Times in UTC.`, '', ...profiles.map(markdown)].join('\n');
  writeFileSync(path.join(reportsDir, `discovery-${stamp}.md`), md);
  writeFileSync(path.join(reportsDir, `discovery-${stamp}.json`), JSON.stringify(profiles, null, 2));

  const baseline: Baseline = { generatedAt: now.toISOString(), days, sites: Object.fromEntries(profiles.map((p) => [p.siteId, p.baseline])) };
  writeFileSync(BASELINE_FILE, JSON.stringify(baseline, null, 2));

  console.log(`\nReport:   reports/discovery-${stamp}.md\nBaseline: config/baseline.json`);
}

main().catch((err) => {
  console.error(`\nDiscovery failed: ${(err as Error).message}`);
  process.exit(1);
});
