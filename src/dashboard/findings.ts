// The findings tracker: problems the team is following up, with a status and notes.
// A finding can be linked to a check (checkKey); while it is "investigating" or "known",
// that check's open alert is shown muted on the dashboard with the finding's note.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from '../config.ts';

export const FINDINGS_FILE = path.join(PROJECT_ROOT, 'state', 'findings.json');
export const FINDING_STATUSES = ['open', 'investigating', 'known', 'fixed'] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];

export interface Finding {
  id: string;
  title: string;
  detail: string;
  status: FindingStatus;
  note: string;
  orders: string[];
  /** Alert key of the check this finding explains (see state/alert-state.json). */
  checkKey?: string;
  createdAt: string;
  updatedAt: string;
  history: Array<{ at: string; status: FindingStatus; note: string }>;
}

const CHECK = {
  paymentMix: 'monitor:AMER order flow › every usual payment method is taking orders',
  ready: 'monitor:AMER order status › no orders stuck in "ready for export"',
  late: 'monitor:AMER order status › exported orders ship on time',
  data: 'monitor:AMER order data: every recent placed order has complete data',
};

/** Starting list: the findings from discovery and the first live runs (2026-11-30). */
const SEED: Array<Pick<Finding, 'title' | 'detail' | 'orders'> & { checkKey?: string }> = [
  {
    title: 'Apple Pay: no orders since Nov 18',
    detail: 'No DW_APPLE_PAY (Adyen) orders since 2026-11-18 05:01 UTC. Apple Pay ran for only 24 h after the Braintree → Adyen switch on Nov 17.',
    orders: [],
    checkKey: CHECK.paymentMix,
  },
  {
    title: 'Braintree retired?',
    detail: 'ApplePay and CREDIT_CARD (Braintree) have had no orders since 2026-11-17 05:05 UTC. Confirm, then keep them in paymentMix.ignore.',
    orders: [],
  },
  {
    title: 'Global-e orders stuck in "ready for export"',
    detail: 'Two Global-e (international) orders from Nov 29 never exported; normal orders export within ~10 min.',
    orders: ['PSA3148434', 'PSA3148105'],
    checkKey: CHECK.ready,
  },
  {
    title: 'Exported but not shipped after 7+ days',
    detail: 'Exported orders with no shipment update after more than 7 days.',
    orders: ['PSA3113628', 'PSA3100466'],
    checkKey: CHECK.late,
  },
  { title: 'Negative order totals', detail: '9 orders at −0.01 / −0.02 in 14 days, likely a rounding bug.', orders: [] },
  {
    title: 'Adyen orders without a Signifyd case',
    detail: 'About 1 Adyen order per day has no c_SignifydCaseID.',
    orders: [],
    checkKey: CHECK.data,
  },
  { title: 'Paid orders with no payment instrument', detail: '16 orders in 14 days with a total above $0 and no payment instrument.', orders: [] },
];

export function loadFindings(): Finding[] {
  if (!existsSync(FINDINGS_FILE)) {
    const now = new Date().toISOString();
    const seeded = SEED.map((s) => ({ id: randomUUID(), status: 'open' as const, note: '', createdAt: now, updatedAt: now, history: [], ...s }));
    saveFindings(seeded);
    return seeded;
  }
  return JSON.parse(readFileSync(FINDINGS_FILE, 'utf8')) as Finding[];
}

export function saveFindings(findings: Finding[]) {
  mkdirSync(path.dirname(FINDINGS_FILE), { recursive: true });
  const tmp = `${FINDINGS_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(findings, null, 2));
  renameSync(tmp, FINDINGS_FILE);
}

const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const cleanOrders = (v: unknown) =>
  Array.isArray(v) ? [...new Set(v.map((o) => clean(o, 50)).filter((o) => /^[A-Za-z0-9_-]+$/.test(o)))].slice(0, 50) : [];
const isStatus = (v: unknown): v is FindingStatus => FINDING_STATUSES.includes(v as FindingStatus);

export function createFinding(input: Record<string, unknown>): Finding {
  const title = clean(input.title, 200);
  if (!title) throw new Error('title is required');
  const now = new Date().toISOString();
  const status = isStatus(input.status) ? input.status : 'open';
  const note = clean(input.note, 2000);
  const finding: Finding = {
    id: randomUUID(),
    title,
    detail: clean(input.detail, 2000),
    status,
    note,
    orders: cleanOrders(input.orders),
    checkKey: clean(input.checkKey, 300) || undefined,
    createdAt: now,
    updatedAt: now,
    history: [{ at: now, status, note }],
  };
  const all = loadFindings();
  all.unshift(finding);
  saveFindings(all);
  return finding;
}

export function updateFinding(id: string, input: Record<string, unknown>): Finding {
  const all = loadFindings();
  const f = all.find((x) => x.id === id);
  if (!f) throw new Error('not found');
  if (input.status !== undefined) {
    if (!isStatus(input.status)) throw new Error(`status must be one of ${FINDING_STATUSES.join(', ')}`);
    f.status = input.status;
  }
  if (input.note !== undefined) f.note = clean(input.note, 2000);
  if (input.title !== undefined && clean(input.title, 200)) f.title = clean(input.title, 200);
  if (input.detail !== undefined) f.detail = clean(input.detail, 2000);
  if (input.orders !== undefined) f.orders = cleanOrders(input.orders);
  f.updatedAt = new Date().toISOString();
  f.history.push({ at: f.updatedAt, status: f.status, note: f.note });
  saveFindings(all);
  return f;
}
