// Storefront journeys (browser checks of the live shop, tests/storefront).
// Pure functions: turn Playwright's JSON report into one record per run, and decide alerts.
import path from 'node:path';
import { cleanErrorMessage } from '../alerts/alert-reporter.ts';
import type { CheckOutcome } from '../alerts/state.ts';
import { PROJECT_ROOT } from '../config.ts';

export const STOREFRONT_DIR_OUT = path.join(PROJECT_ROOT, 'reports', 'storefront');
export const STOREFRONT_RUNS_FILE = path.join(PROJECT_ROOT, 'reports', 'storefront-runs.jsonl');
export const STOREFRONT_STATE_FILE = path.join(PROJECT_ROOT, 'state', 'storefront-state.json');
export const STOREFRONT_ALERT_FILE = path.join(PROJECT_ROOT, 'state', 'storefront-alert-state.json');
export const STOREFRONT_HEARTBEAT_FILE = path.join(PROJECT_ROOT, 'state', 'storefront-heartbeat.json');

/** Step titles from before the journeys moved into this project, so older history charts under the same names. */
const STEP_NAMES: Record<string, string> = {
  'Add product to cart': 'Add to cart',
  'Verify mini cart': 'Mini cart',
  'Navigate to checkout from mini cart': 'Go to checkout',
  'Verify Checkout page is opened': 'Checkout page',
};

export interface StepResult {
  title: string;
  seconds: number;
  ok: boolean;
}

export interface JourneyResult {
  key: string;
  name: string;
  /** flaky = failed once, passed on the retry. */
  status: 'passed' | 'failed' | 'flaky' | 'skipped';
  seconds: number;
  steps: StepResult[];
  failedStep: string | null;
  error: string | null;
  flakyError: string | null;
  category: string | null;
  product: string | null;
  serverErrors: number;
  serverErrorDetail: string | null;
  /** Report paths of the failure screenshot and trace (copied by the scheduler). */
  screenshotPath: string | null;
  tracePath: string | null;
  /** Folder under reports/storefront/failures, set by the scheduler once copied. */
  failureDir?: string | null;
}

export interface StorefrontRun {
  at: string;
  seconds: number;
  /** false = the runner itself broke (no report, crash, timeout). */
  ok: boolean;
  problem: string | null;
  journeys: JourneyResult[];
}

interface JsonStep {
  title: string;
  duration: number;
  error?: { message?: string };
}
interface JsonResult {
  status: string;
  duration: number;
  error?: { message?: string };
  steps?: JsonStep[];
  annotations?: Array<{ type: string; description?: string }>;
  attachments?: Array<{ name: string; path?: string; contentType: string }>;
}
interface JsonSuite {
  title: string;
  specs?: Array<{
    title: string;
    tests?: Array<{ status: string; annotations?: Array<{ type: string; description?: string }>; results?: JsonResult[] }>;
  }>;
  suites?: JsonSuite[];
}
export interface JsonReport {
  suites?: JsonSuite[];
  errors?: Array<{ message?: string }>;
  stats?: { startTime?: string; duration?: number };
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const secs = (ms: number) => +(ms / 1000).toFixed(1);

/** "Shopper journey: home, …" → "Shopper journey". */
export const journeyName = (specTitle: string) => specTitle.split(':')[0]!.trim();

/**
 * False when the steps add up to more than the whole journey. Step times use the wall clock and the
 * journey time a steady clock, so this means the clock jumped mid-run (Docker Desktop's VM resyncing
 * after the Mac slept): the step times are wrong and must not count towards the usual times.
 */
export const stepTimesReliable = (j: Pick<JourneyResult, 'seconds' | 'steps'>) =>
  j.steps.reduce((sum, s) => sum + s.seconds, 0) <= j.seconds + 2;

export function parseJourneys(report: JsonReport): JourneyResult[] {
  const out: JourneyResult[] = [];
  const walk = (suites: JsonSuite[]) => {
    for (const s of suites) {
      for (const spec of s.specs ?? []) {
        for (const t of spec.tests ?? []) {
          const results = t.results ?? [];
          // The last attempt: for a failure that is the final failing retry, for flaky the passing one.
          const shown = results.at(-1);
          const status: JourneyResult['status'] =
            t.status === 'skipped' ? 'skipped' : t.status === 'flaky' ? 'flaky' : t.status === 'expected' ? 'passed' : 'failed';
          const notes = [...(shown?.annotations ?? []), ...(t.annotations ?? [])];
          const note = (type: string) => notes.find((a) => a.type === type)?.description ?? null;
          const serverNote = note('Server errors');
          const steps = (shown?.steps ?? []).map((st) => ({
            title: STEP_NAMES[st.title] ?? st.title,
            seconds: secs(st.duration),
            ok: !st.error,
          }));
          const name = journeyName(spec.title);
          out.push({
            key: slug(name),
            name,
            status,
            seconds: secs(shown?.duration ?? 0),
            steps,
            failedStep: status === 'failed' ? (steps.find((st) => !st.ok)?.title ?? null) : null,
            error: status === 'failed' ? cleanErrorMessage(shown?.error?.message) : null,
            // Flaky: why the first attempt failed (the retry passed), to spot unstable steps.
            flakyError:
              status === 'flaky'
                ? cleanErrorMessage(results.find((r) => r.status !== 'passed')?.error?.message)
                : null,
            category: note('Category'),
            product: note('Product'),
            serverErrors: serverNote ? parseInt(serverNote, 10) || 0 : 0,
            serverErrorDetail: serverNote && serverNote !== '0' ? serverNote : null,
            screenshotPath: shown?.attachments?.find((a) => a.name === 'screenshot' && a.path)?.path ?? null,
            tracePath: shown?.attachments?.find((a) => a.name === 'trace' && a.path)?.path ?? null,
          });
        }
      }
      walk(s.suites ?? []);
    }
  };
  walk(report.suites ?? []);
  return out;
}

// ---------- alerts ----------

export interface StorefrontState {
  lastRunAt: string | null;
  /** Failed runs in a row, per journey key ('runner' = the run itself broke). */
  consecutiveFails: Record<string, number>;
}

/** The known product failing means the site itself is likely broken; a random product may just be that product. */
const SEVERITY: Record<string, 'critical' | 'warning'> = { 'known-product': 'critical' };

/**
 * @param openAlertKeys - currently open storefront alerts; one whose journey no longer runs is resolved.
 */
export function storefrontOutcomes(
  run: StorefrontRun,
  previous: StorefrontState,
  failsBeforeAlert: number,
  openAlertKeys: string[] = [],
): { outcomes: CheckOutcome[]; state: StorefrontState } {
  const fails = { ...previous.consecutiveFails };
  const outcomes: CheckOutcome[] = [];

  const runnerKey = 'storefront:runner';
  fails.runner = run.ok ? 0 : (fails.runner ?? 0) + 1;
  const runnerTitle = 'Storefront journeys ran';
  if (!run.ok) {
    outcomes.push(
      fails.runner >= failsBeforeAlert
        ? { key: runnerKey, title: runnerTitle, severity: 'warning', status: 'failed', message: `The browser checks could not run ${fails.runner} times in a row: ${run.problem}` }
        : { key: runnerKey, title: runnerTitle, severity: 'warning', status: 'skipped' },
    );
    return { outcomes, state: { lastRunAt: run.at, consecutiveFails: fails } };
  }
  outcomes.push({ key: runnerKey, title: runnerTitle, severity: 'warning', status: 'passed' });

  for (const j of run.journeys) {
    const key = `storefront:${j.key}`;
    const title = `Storefront: ${j.name}`;
    const severity = SEVERITY[j.key] ?? 'warning';
    if (j.status === 'skipped') {
      outcomes.push({ key, title, severity, status: 'skipped' });
      continue;
    }
    if (j.status !== 'failed') {
      fails[j.key] = 0;
      outcomes.push({ key, title, severity, status: 'passed' });
      continue;
    }
    fails[j.key] = (fails[j.key] ?? 0) + 1;
    if (fails[j.key]! < failsBeforeAlert) {
      outcomes.push({ key, title, severity, status: 'skipped' });
      continue;
    }
    const lines = [
      `Failed ${fails[j.key]} runs in a row, at step "${j.failedStep ?? 'unknown'}".`,
      j.error ?? '',
      j.category ? `Category: ${j.category}` : '',
      j.product ? `Product: ${j.product}` : '',
      'Screenshot and trace: dashboard → Storefront.',
    ].filter(Boolean);
    outcomes.push({ key, title, severity, status: 'failed', message: lines.join('\n') });
  }

  // Journeys that were removed: forget their count, resolve their alert.
  const running = new Set(['runner', ...run.journeys.map((j) => j.key)]);
  for (const k of Object.keys(fails)) if (!running.has(k)) delete fails[k];
  for (const key of openAlertKeys) {
    if (!running.has(key.replace(/^storefront:/, ''))) {
      outcomes.push({ key, title: key, severity: 'warning', status: 'passed' });
    }
  }
  return { outcomes, state: { lastRunAt: run.at, consecutiveFails: fails } };
}
