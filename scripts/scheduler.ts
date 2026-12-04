// Runs the monitor every MONITOR_INTERVAL_MINUTES (default 5), on the clock (:00, :05, …).
// This is the Docker container's main process. Locally: npm run scheduler (or -- --once).
//
// Each run:
//   - runs the Playwright checks (scapi-health, then monitor); the alert reporter sends alerts
//   - logs one summary line
//   - appends the run to reports/runs.jsonl (history)
//   - records orders per hour in state/order-counts.json (the self-updating baseline)
//   - writes state/heartbeat.json (used by the Docker health check)
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { thresholds } from '../config/thresholds.ts';
import { loadBaseline } from '../src/baseline.ts';
import { PROJECT_ROOT } from '../src/config.ts';
import { appendWithRetention, computeMetrics, METRICS_FILE, RUNS_FILE } from '../src/monitor/metrics.ts';
import { recordOrderCounts } from '../src/monitor/order-counts.ts';
import { readSnapshot } from '../src/monitor/snapshot.ts';
import { recordZeroOrders } from '../src/orders/zero.ts';

const intervalMin = Number(process.env.MONITOR_INTERVAL_MINUTES ?? 5);
const once = process.argv.includes('--once');
const playwrightCli = createRequire(import.meta.url).resolve('@playwright/test/cli');
const reportFile = path.join(PROJECT_ROOT, 'reports', 'last-run.json');
const heartbeatFile = path.join(PROJECT_ROOT, 'state', 'heartbeat.json');

let child: ChildProcess | undefined;
let stopping = false;

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface JsonSuite {
  title: string;
  specs?: Array<{ title: string; ok: boolean; tests?: Array<{ status: string; projectName: string }> }>;
  suites?: JsonSuite[];
}

/** Titles of failing and skipped checks from Playwright's JSON report. */
function collect(suites: JsonSuite[], trail: string[] = [], out = { failing: [] as string[], skipped: [] as string[] }) {
  for (const s of suites) {
    const here = s.title.endsWith('.ts') ? trail : [...trail, s.title];
    for (const spec of s.specs ?? []) {
      const title = [...here, spec.title].join(' › ');
      if (!spec.ok) out.failing.push(title);
      else if (spec.tests?.every((t) => t.status === 'skipped')) out.skipped.push(title);
    }
    collect(s.suites ?? [], here, out);
  }
  return out;
}

async function runChecks() {
  const started = Date.now();
  const exitCode = await new Promise<number>((resolve) => {
    child = spawn(process.execPath, [playwrightCli, 'test', '--project=scapi-health', '--project=monitor'], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, MONITOR_SCHEDULED: '1' },
      stdio: 'inherit',
    });
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 130 : 1)));
    child.on('error', () => resolve(1));
  });
  child = undefined;

  const seconds = Math.round((Date.now() - started) / 1000);
  let summary: Record<string, unknown> = { at: new Date(started).toISOString(), seconds, exitCode };
  let ok = false;
  try {
    const report = JSON.parse(readFileSync(reportFile, 'utf8'));
    const st = report.stats ?? {};
    const { failing, skipped } = collect(report.suites ?? []);
    const errors: string[] = (report.errors ?? []).map((e: { message?: string }) => (e.message ?? '').split('\n')[0]);
    // ok = the monitor itself worked. Failing checks are reported through alerts, not here.
    ok = errors.length === 0 && Date.parse(st.startTime) >= started - 5000;
    summary = { ...summary, passed: (st.expected ?? 0) + (st.flaky ?? 0), failing, skipped: skipped.length, errors };
    log(
      `run ${ok ? 'done' : 'BROKEN'} in ${seconds} s: ${summary.passed} passed, ${failing.length} failing, ${skipped.length} skipped` +
        (failing.length ? `\n    failing: ${failing.join('\n             ')}` : '') +
        (errors.length ? `\n    errors: ${errors.join(' | ')}` : ''),
    );
  } catch (err) {
    log(`run BROKEN in ${seconds} s: no report (${(err as Error).message})`);
  }

  appendWithRetention(RUNS_FILE, { ...summary, at: String(summary.at), ok });

  // Dashboard numbers, from this run's snapshot (skipped if SCAPI failed and no fresh snapshot exists).
  try {
    const snapshot = readSnapshot();
    if (snapshot && Date.parse(snapshot.takenAt) >= started - 5000) {
      appendWithRetention(METRICS_FILE, computeMetrics(snapshot, loadBaseline(), thresholds));
      recordOrderCounts(snapshot, thresholds);
      const newZero = recordZeroOrders(
        Object.fromEntries(Object.entries(snapshot.sites).map(([site, s]) => [site, s.recent])),
        new Date(),
      );
      if (newZero) log(`$0 orders: ${newZero} new (dashboard → $0 orders)`);
    }
  } catch (err) {
    log(`metrics not saved: ${(err as Error).message}`);
  }
  mkdirSync(path.dirname(heartbeatFile), { recursive: true });
  const previous = existsSync(heartbeatFile) ? JSON.parse(readFileSync(heartbeatFile, 'utf8')) : {};
  writeFileSync(
    heartbeatFile,
    JSON.stringify({ lastRunAt: summary.at, lastOk: ok, lastOkAt: ok ? summary.at : previous.lastOkAt, intervalMin }, null, 2),
  );
}

async function main() {
  log(`order monitor scheduler: every ${intervalMin} min${once ? ' (once)' : ''}`);
  if (once) return runChecks();

  const intervalMs = intervalMin * 60_000;
  while (!stopping) {
    const next = Math.ceil((Date.now() + 1000) / intervalMs) * intervalMs;
    await sleep(next - Date.now());
    if (stopping) break;
    await runChecks();
  }
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    log(`${signal}: stopping`);
    stopping = true;
    if (child) child.kill('SIGTERM');
    else process.exit(0);
  });
}

main().then(
  () => process.exit(0),
  (err) => {
    log(`scheduler crashed: ${(err as Error).stack}`);
    process.exit(1);
  },
);
