// Look up one production order and explain whether the monitor sees a problem with it.
//
//   npm run order -- PSA3148434
//   npm run order -- PSA3148434 PSA3148105        # several at once
//   npm run order -- PSA3148434 --site AMER --json  # also print the full order, redacted
//
// Read-only. Prints no customer data (names, emails, addresses).
import { parseArgs } from 'node:util';
import { thresholds } from '../config/thresholds.ts';
import { loadScapiConfig } from '../src/config.ts';
import { describeOrder, type OrderSummary } from '../src/orders/describe.ts';
import { redact } from '../src/redact.ts';
import { ScapiError, ScapiOrdersClient } from '../src/scapi/client.ts';

const { values: args, positionals: orderNos } = parseArgs({
  allowPositionals: true,
  options: { site: { type: 'string' }, json: { type: 'boolean', default: false } },
});

const row = (label: string, value: unknown) => console.log(`  ${label.padEnd(22)} ${value ?? '-'}`);

function print(s: OrderSummary) {
  console.log(`\n━━ ${s.orderNo} ━━`);
  row('Created', `${s.creationDate} (${s.age} ago)`);
  row('Created by', `${s.createdBy ?? '-'}${s.channelType ? ` (${s.channelType})` : ''}`);
  row('Last modified', s.lastModified);
  console.log('\n  Statuses');
  for (const [k, v] of s.statuses) row(`  ${k}`, v);
  console.log('\n  Money');
  row('  Order total', `${s.orderTotal ?? '-'} ${s.currency ?? ''}`);
  row('  Tax total', s.taxTotal);
  console.log('\n  Payment');
  for (const p of s.payments) {
    row(`  ${p.method}${p.cardType ? ` ${p.cardType}` : ''}`, `${p.amount ?? '-'}; ${p.hasTransactionId ? 'transaction ID present' : 'NO transaction ID'}`);
  }
  if (!s.payments.length) row('  (none)', 'no payment instrument');
  console.log('\n  Shipping');
  for (const sh of s.shipments) row(`  Shipment ${sh.id}`, `${sh.method ?? 'no method'}; ${sh.country ?? '?'}; tracking ${sh.hasTracking ? 'present' : 'none yet'}`);
  console.log('\n  Integrations');
  for (const i of s.integrations) row(`  ${i.label}`, i.value);
  console.log('\n  Monitor verdict');
  if (s.problems.length === 0) console.log("  ✅ No problems by the monitor's rules.");
  else for (const p of s.problems) console.log(`  ❌ ${p}`);
  if (!s.placed) console.log('  (Data checks skipped: not a placed order.)');
}

async function main() {
  if (orderNos.length === 0) {
    console.error('Usage: npm run order -- <orderNo> [<orderNo> …] [--site AMER] [--json]');
    process.exit(2);
  }
  const cfg = loadScapiConfig();
  const client = new ScapiOrdersClient(cfg);
  const siteId = args.site ?? cfg.siteIds[0]!;
  const now = new Date();
  let failed = 0;
  for (const no of orderNos) {
    try {
      const order = await client.getOrder(siteId, no);
      print(describeOrder(order, now, thresholds));
      if (args.json) console.log('\n' + JSON.stringify(redact(order), null, 2));
    } catch (err) {
      failed++;
      const notFound = err instanceof ScapiError && err.status === 404;
      console.error(`\n━━ ${no} ━━\n  ${notFound ? `Not found on site ${siteId}.` : (err as Error).message}`);
    }
  }
  process.exit(failed ? 1 : 0);
}

main();
