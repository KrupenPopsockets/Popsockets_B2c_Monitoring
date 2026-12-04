// Runs the storefront journeys (browser checks of the live shop) every STOREFRONT_INTERVAL_MINUTES
// (default 15), at STOREFRONT_OFFSET_MINUTES past (default 2: :02, :17, :32, :47), so it does not
// start together with the 5-minute order checks. Main process of the storefront-monitor container.
// Locally: npm run storefront (or -- --once).
//
// The journeys are tests/storefront (config: playwright.storefront.config.ts, config/storefront.ts).
// They never type an email, address, login or card, and never place an order.
//
// Each run:
//   - runs the journeys (JSON report → reports/storefront/last-run.json)
//   - copies the screenshot and trace of a failed journey to reports/storefront/failures/
//   - appends the run to reports/storefront-runs.jsonl (HISTORY_DAYS)
//   - alerts when a journey fails STOREFRONT_FAILS_BEFORE_ALERT runs in a row (default 2)
//   - writes state/storefront-heartbeat.json (Docker health check)
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { reconcile, loadState, saveState } from '../src/alerts/state.ts';
import { sendNotifications } from '../src/alerts/notify.ts';
import { loadAlertConfig, PROJECT_ROOT } from '../src/config.ts';
import { appendWithRetention } from '../src/monitor/metrics.ts';
import {
  parseJourneys,
  storefrontOutcomes,
  STOREFRONT_ALERT_FILE,
  STOREFRONT_DIR_OUT,
  STOREFRONT_HEARTBEAT_FILE,
  STOREFRONT_RUNS_FILE,
  STOREFRONT_STATE_FILE,
  type JsonReport,
  type StorefrontRun,
  type StorefrontState,
} from '../src/storefront/results.ts';

const intervalMin = Number(process.env.STOREFRONT_INTERVAL_MINUTES ?? 15);
const offsetMin = Number(process.env.STOREFRONT_OFFSET_MINUTES ?? 2);
const failsBeforeAlert = Number(process.env.STOREFRONT_FAILS_BEFORE_ALERT ?? 2);
const timeoutMin = Number(process.env.STOREFRONT_TIMEOUT_MINUTES ?? 10);
const once = process.argv.includes('--once');

const reportFile = path.join(STOREFRONT_DIR_OUT, 'last-run.json');
const failuresDir = path.join(STOREFRONT_DIR_OUT, 'failures');
const KEEP_FAILURES = 50;

let child: ChildProcess | undefined;
let stopping = false;

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const PLAYWRIGHT_CLI = path.join(PROJECT_ROOT, 'node_modules', '@playwright', 'test', 'cli.js');
const CONFIG = 'playwright.storefront.config.ts';
const shopUrl = () => new URL(process.env.STOREFRONT_URL ?? 'https://www.popsockets.com/en-us').host;

/** Only what the browser run needs: the order monitor's secrets are not passed on. */
function childEnv(): NodeJS.ProcessEnv {
  const keep = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'TZ', 'PLAYWRIGHT_BROWSERS_PATH', 'STOREFRONT_URL'];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keep) if (process.env[k]) env[k] = process.env[k];
  return { ...env, CI: '1', PLAYWRIGHT_JSON_OUTPUT_FILE: reportFile };
}

async function runPlaywright(): Promise<{ exitCode: number; timedOut: boolean }> {
  rmSync(reportFile, { force: true });
  let timedOut = false;
  const exitCode = await new Promise<number>((resolve) => {
    child = spawn(
      process.execPath,
      [PLAYWRIGHT_CLI, 'test', `--config=${CONFIG}`, '--reporter=json'],
      { cwd: PROJECT_ROOT, env: childEnv(), stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let stderr = '';
    child.stderr?.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)));
    const timer = setTimeout(() => {
      timedOut = true;
      child?.kill('SIGTERM');
    }, timeoutMin * 60_000);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (stderr.trim() && code !== 0 && code !== 1) log(`playwright stderr: ${stderr.trim().split('\n').slice(-5).join(' | ')}`);
      resolve(code ?? (signal ? 130 : 1));
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      log(`could not start playwright: ${err.message}`);
      resolve(1);
    });
  });
  child = undefined;
  return { exitCode, timedOut };
}

/** Keeps the screenshot and trace of each failed journey (the results folder is wiped every run). */
function keepFailureFiles(run: StorefrontRun) {
  for (const j of run.journeys) {
    if (j.status !== 'failed' || (!j.screenshotPath && !j.tracePath)) continue;
    const dir = `${run.at.replace(/[:.]/g, '-')}-${j.key}`;
    const target = path.join(failuresDir, dir);
    mkdirSync(target, { recursive: true });
    if (j.screenshotPath && existsSync(j.screenshotPath)) copyFileSync(j.screenshotPath, path.join(target, 'screenshot.png'));
    if (j.tracePath && existsSync(j.tracePath)) copyFileSync(j.tracePath, path.join(target, 'trace.zip'));
    j.failureDir = dir;
  }
  // Report paths are temporary; don't keep them in the history.
  for (const j of run.journeys) {
    j.screenshotPath = null;
    j.tracePath = null;
  }
  if (existsSync(failuresDir)) {
    const dirs = readdirSync(failuresDir).sort();
    for (const old of dirs.slice(0, Math.max(0, dirs.length - KEEP_FAILURES))) rmSync(path.join(failuresDir, old), { recursive: true, force: true });
  }
}

function loadStorefrontState(): StorefrontState {
  try {
    return JSON.parse(readFileSync(STOREFRONT_STATE_FILE, 'utf8')) as StorefrontState;
  } catch {
    return { lastRunAt: null, consecutiveFails: {} };
  }
}

async function runOnce() {
  const started = Date.now();
  const at = new Date(started).toISOString();
  mkdirSync(STOREFRONT_DIR_OUT, { recursive: true });

  let run: StorefrontRun;
  try {
    const { exitCode, timedOut } = await runPlaywright();
    const seconds = Math.round((Date.now() - started) / 1000);
    if (timedOut) {
      run = { at, seconds, ok: false, problem: `timed out after ${timeoutMin} min`, journeys: [] };
    } else if (!existsSync(reportFile)) {
      run = { at, seconds, ok: false, problem: `no report (Playwright exit code ${exitCode})`, journeys: [] };
    } else {
      const report = JSON.parse(readFileSync(reportFile, 'utf8')) as JsonReport;
      const journeys = parseJourneys(report);
      const errors = (report.errors ?? []).map((e) => (e.message ?? '').split('\n')[0]).filter(Boolean);
      const problem = errors.length ? errors.join(' | ') : journeys.length ? null : 'no journeys ran';
      run = { at, seconds, ok: !problem, problem, journeys };
    }
  } catch (err) {
    run = { at, seconds: Math.round((Date.now() - started) / 1000), ok: false, problem: (err as Error).message, journeys: [] };
  }

  keepFailureFiles(run);
  appendWithRetention(STOREFRONT_RUNS_FILE, run);

  const openAlerts = loadState(STOREFRONT_ALERT_FILE);
  const { outcomes, state } = storefrontOutcomes(run, loadStorefrontState(), failsBeforeAlert, Object.keys(openAlerts));
  writeFileSync(STOREFRONT_STATE_FILE, JSON.stringify(state, null, 2));
  const alerts = reconcile(openAlerts, outcomes, new Date(), loadAlertConfig().repeatMinutes);
  saveState(STOREFRONT_ALERT_FILE, alerts.state);
  await sendNotifications(alerts.notifications, loadAlertConfig());

  const summary = run.ok
    ? run.journeys
        .map((j) => `${j.name}: ${j.status}${j.status === 'failed' ? ` at "${j.failedStep}" (${state.consecutiveFails[j.key]} in a row)` : ''} ${j.seconds} s`)
        .join(' · ')
    : `BROKEN: ${run.problem}`;
  log(`storefront run in ${run.seconds} s: ${summary}`);

  writeFileSync(
    STOREFRONT_HEARTBEAT_FILE,
    JSON.stringify({ lastRunAt: at, lastOk: run.ok, intervalMin, shop: shopUrl() }, null, 2),
  );
}

async function main() {
  log(`PopPulse storefront monitor: every ${intervalMin} min at +${offsetMin} min, ${shopUrl()}${once ? ' (once)' : ''}`);
  if (!existsSync(PLAYWRIGHT_CLI)) throw new Error(`Playwright not installed: ${PLAYWRIGHT_CLI} (run npm install)`);
  if (once) return runOnce();

  const intervalMs = intervalMin * 60_000;
  const offsetMs = offsetMin * 60_000;
  while (!stopping) {
    const next = Math.ceil((Date.now() + 1000 - offsetMs) / intervalMs) * intervalMs + offsetMs;
    await sleep(next - Date.now());
    if (stopping) break;
    await runOnce();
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
    log(`storefront scheduler crashed: ${(err as Error).stack}`);
    process.exit(1);
  },
);
