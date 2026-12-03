// Remembers which checks are currently failing, so each problem alerts once,
// repeats only after a cool-down, and sends a "resolved" message when it clears.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export type Severity = 'critical' | 'warning';

export interface OpenAlert {
  title: string;
  severity: Severity;
  firstFailedAt: string;
  lastSentAt: string;
  lastMessage: string;
}

export type AlertState = Record<string, OpenAlert>;

export type CheckOutcome = { key: string; title: string; severity: Severity } & (
  | { status: 'passed' }
  | { status: 'failed'; message: string }
  | { status: 'skipped' }
);

export type Notification =
  | { kind: 'firing'; key: string; alert: OpenAlert; repeat: boolean }
  | { kind: 'resolved'; key: string; alert: OpenAlert; resolvedAt: string };

/** Decides what to send. Pure: returns the new state and the notifications. */
export function reconcile(
  state: AlertState,
  outcomes: CheckOutcome[],
  now: Date,
  repeatMinutes: number,
): { state: AlertState; notifications: Notification[] } {
  const next: AlertState = { ...state };
  const notifications: Notification[] = [];
  const nowIso = now.toISOString();

  for (const o of outcomes) {
    const open = next[o.key];
    if (o.status === 'failed') {
      if (!open) {
        const alert = { title: o.title, severity: o.severity, firstFailedAt: nowIso, lastSentAt: nowIso, lastMessage: o.message };
        next[o.key] = alert;
        notifications.push({ kind: 'firing', key: o.key, alert, repeat: false });
      } else {
        const due = now.getTime() - Date.parse(open.lastSentAt) >= repeatMinutes * 60_000;
        const alert = { ...open, severity: o.severity, lastMessage: o.message, lastSentAt: due ? nowIso : open.lastSentAt };
        next[o.key] = alert;
        if (due) notifications.push({ kind: 'firing', key: o.key, alert, repeat: true });
      }
    } else if (o.status === 'passed' && open) {
      delete next[o.key];
      notifications.push({ kind: 'resolved', key: o.key, alert: open, resolvedAt: nowIso });
    }
    // skipped: leave any open alert as it is
  }
  return { state: next, notifications };
}

export function loadState(file: string): AlertState {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as AlertState;
  } catch {
    return {};
  }
}

export function saveState(file: string, state: AlertState) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, file);
}
