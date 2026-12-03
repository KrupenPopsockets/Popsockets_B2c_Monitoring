// Playwright reporter that turns monitor check results into alerts.
import path from 'node:path';
import type { FullResult, Reporter, TestCase, TestResult } from '@playwright/test/reporter';
import { loadAlertConfig, PROJECT_ROOT } from '../config.ts';
import { sendNotifications } from './notify.ts';
import { loadState, reconcile, saveState, type CheckOutcome } from './state.ts';

const MONITOR_PROJECTS = new Set(['scapi-health', 'monitor']);
const STATE_FILE = path.join(PROJECT_ROOT, 'state', 'alert-state.json');

/** Keeps the custom message from expect(value, message) and drops matcher output and ANSI codes. */
export function cleanErrorMessage(raw: string | undefined): string {
  const text = (raw ?? 'Unknown failure').replace(/\u001b\[[0-9;]*m/g, '').replace(/^Error:\s*/, '');
  const cut = text.search(/\n\s*\n\s*expect\(|\n\s*expect\(/);
  return (cut > 0 ? text.slice(0, cut) : text).trim().slice(0, 3500);
}

export default class AlertReporter implements Reporter {
  private readonly tests = new Map<string, TestCase>();
  private readonly lastResult = new Map<string, TestResult>();

  onTestEnd(test: TestCase, result: TestResult) {
    this.tests.set(test.id, test);
    this.lastResult.set(test.id, result);
  }

  async onEnd(_result: FullResult) {
    const outcomes: CheckOutcome[] = [];
    for (const [id, test] of this.tests) {
      const project = test.parent.project()?.name ?? '';
      if (!MONITOR_PROJECTS.has(project)) continue;
      const title = test.titlePath().slice(3).join(' › ') || test.title; // drop root, project, file
      const key = `${project}:${title}`;
      const severity = test.tags.includes('@critical') ? 'critical' : 'warning';
      const outcome = test.outcome();
      if (outcome === 'skipped') outcomes.push({ key, title, severity, status: 'skipped' });
      else if (outcome === 'expected' || outcome === 'flaky') outcomes.push({ key, title, severity, status: 'passed' });
      else outcomes.push({ key, title, severity, status: 'failed', message: cleanErrorMessage(this.lastResult.get(id)?.error?.message) });
    }
    if (outcomes.length === 0) return;

    const cfg = loadAlertConfig();
    const { state, notifications } = reconcile(loadState(STATE_FILE), outcomes, new Date(), cfg.repeatMinutes);
    await sendNotifications(notifications, cfg);
    saveState(STATE_FILE, state);

    const failing = outcomes.filter((o) => o.status === 'failed').length;
    console.log(`[alert] ${outcomes.length} checks, ${failing} failing, ${notifications.length} notification(s) sent.`);
  }

  /** True so that, in scheduled mode, Playwright doesn't add its own verbose console reporter. */
  printsToStdio() {
    return true;
  }
}
