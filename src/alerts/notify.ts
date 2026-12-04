import type { AlertConfig } from '../config.ts';
import type { Notification } from './state.ts';

const fmtTime = (iso: string) => iso.replace('T', ' ').slice(0, 16) + ' UTC';

function headline(n: Notification): string {
  if (n.kind === 'resolved') return `✅ RESOLVED: ${n.alert.title}`;
  const icon = n.alert.severity === 'critical' ? '🔴 CRITICAL' : '🟠 WARNING';
  return `${icon}${n.repeat ? ' (still failing)' : ''}: ${n.alert.title}`;
}

function bodyLines(n: Notification): string[] {
  if (n.kind === 'resolved') return [`Failing since ${fmtTime(n.alert.firstFailedAt)}, resolved ${fmtTime(n.resolvedAt)}.`];
  return [...n.alert.lastMessage.split('\n'), '', `Failing since ${fmtTime(n.alert.firstFailedAt)}.`];
}

/**
 * Teams "Workflows" webhook payload (Adaptive Card). Each line is its own TextBlock, because
 * Teams collapses single line breaks inside one TextBlock.
 */
export function teamsPayload(n: Notification) {
  const color = n.kind === 'resolved' ? 'Good' : n.alert.severity === 'critical' ? 'Attention' : 'Warning';
  const lines = bodyLines(n).map((line) => ({
    type: 'TextBlock',
    text: line || ' ',
    wrap: true,
    spacing: 'None',
    ...(line.startsWith('- ') ? { fontType: 'Monospace' } : {}),
  }));
  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          msteams: { width: 'Full' },
          body: [
            { type: 'TextBlock', text: headline(n), weight: 'Bolder', size: 'Medium', color, wrap: true },
            ...lines,
            { type: 'TextBlock', text: 'PopPulse · SFCC production orders · npm run order -- <orderNo> for details', isSubtle: true, size: 'Small', spacing: 'Medium', wrap: true },
          ],
        },
      },
    ],
  };
}

/** Posts one notification. Never throws; returns what happened. */
export async function postToTeams(n: Notification, url: string): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(teamsPayload(n)),
      signal: AbortSignal.timeout(30_000),
    });
    if (res.ok) return { ok: true, detail: `HTTP ${res.status}` };
    const text = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
    return { ok: false, detail: `HTTP ${res.status} ${text}` };
  } catch (err) {
    return { ok: false, detail: (err as Error).message };
  }
}

export async function sendNotifications(notifications: Notification[], cfg: AlertConfig): Promise<void> {
  for (const n of notifications) {
    if (!cfg.enabled || !cfg.teamsWebhookUrl) {
      console.log(`\n[alert dry-run] ${headline(n)}\n${bodyLines(n).join('\n')}\n`);
      continue;
    }
    const r = await postToTeams(n, cfg.teamsWebhookUrl);
    if (r.ok) console.log(`[alert] sent to Teams: ${headline(n)}`);
    else console.error(`[alert] Teams webhook failed for "${n.alert.title}": ${r.detail}`);
  }
}
