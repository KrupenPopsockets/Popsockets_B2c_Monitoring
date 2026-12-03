// Sends one test card to the Teams webhook in .env, to check the connection.
//   npm run alert:test
// Works even while ALERTS_ENABLED=false, so you can test before turning alerts on.
import { loadAlertConfig } from '../src/config.ts';
import { postToTeams } from '../src/alerts/notify.ts';

const cfg = loadAlertConfig();
if (!cfg.teamsWebhookUrl) {
  console.error('TEAMS_WEBHOOK_URL is empty in .env. Create the Teams workflow first (see README "Alerts").');
  process.exit(2);
}

const now = new Date().toISOString();
const result = await postToTeams(
  {
    kind: 'firing',
    key: 'test',
    repeat: false,
    alert: {
      title: 'Test alert from the order monitor (no action needed)',
      severity: 'warning',
      firstFailedAt: now,
      lastSentAt: now,
      lastMessage: 'If you can read this in Teams, the webhook works. Example of how orders are listed:\n- PSA0000001 (12 min old)\n- PSA0000002 (3 h old)',
    },
  },
  cfg.teamsWebhookUrl,
);

if (result.ok) {
  console.log(`Sent (${result.detail}). Check the Teams channel; Workflows can take up to a minute to post.`);
  if (!cfg.enabled) console.log('Alerts are still off. Set ALERTS_ENABLED=true in .env to turn them on.');
} else {
  console.error(`Failed: ${result.detail}`);
  process.exit(1);
}
