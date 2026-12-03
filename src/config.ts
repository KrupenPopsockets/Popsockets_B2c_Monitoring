import { existsSync } from 'node:fs';
import path from 'node:path';

export const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');

const envFile = path.join(PROJECT_ROOT, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

export interface ScapiConfig {
  shortCode: string;
  organizationId: string;
  tenantId: string;
  siteIds: string[];
  clientId: string;
  clientSecret: string;
  scope: string;
}

function env(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function required(name: string): string {
  const value = env(name);
  if (!value) throw new Error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
  return value;
}

/** Site IDs from the env, or [] when not configured (lets test files load without a .env). */
export function configuredSiteIds(): string[] {
  return (env('SCAPI_SITE_IDS') ?? '')
    .split(',')
    .map((s) => s.trim().replace(/^Sites-/, '').replace(/-Site$/, ''))
    .filter(Boolean);
}

export function loadScapiConfig(): ScapiConfig {
  const organizationId = required('SCAPI_ORGANIZATION_ID');
  if (!/^f_ecom_[a-z0-9]{4}_[a-z0-9]{3}$/i.test(organizationId)) {
    throw new Error(`SCAPI_ORGANIZATION_ID "${organizationId}" should look like f_ecom_abcd_prd`);
  }
  const tenantId = env('SCAPI_TENANT_ID') ?? organizationId.replace(/^f_ecom_/i, '');
  let scope = env('SCAPI_SCOPE') ?? 'sfcc.orders';
  // Without the tenant scope, list calls work but GET /orders/{orderNo} returns 403.
  if (!/SALESFORCE_COMMERCE_API:/.test(scope)) scope = `SALESFORCE_COMMERCE_API:${tenantId} ${scope}`;
  if (/\.rw\b/.test(scope)) {
    throw new Error(`Refusing scope "${scope}": the production monitor must only use read-only scopes (sfcc.orders).`);
  }
  const siteIds = configuredSiteIds();
  if (siteIds.length === 0) throw new Error('Missing SCAPI_SITE_IDS, e.g. AMER');

  return {
    shortCode: required('SCAPI_SHORT_CODE'),
    organizationId,
    tenantId,
    siteIds,
    clientId: required('SCAPI_CLIENT_ID'),
    clientSecret: required('SCAPI_CLIENT_SECRET'),
    scope,
  };
}

export interface AlertConfig {
  enabled: boolean;
  teamsWebhookUrl?: string;
  repeatMinutes: number;
}

export function loadAlertConfig(): AlertConfig {
  return {
    enabled: env('ALERTS_ENABLED') === 'true',
    teamsWebhookUrl: env('TEAMS_WEBHOOK_URL'),
    repeatMinutes: Number(env('ALERT_REPEAT_MINUTES') ?? 60),
  };
}
