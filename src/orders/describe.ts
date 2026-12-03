// One order, summarised for people: statuses, payment, integrations, and the monitor's verdict.
// Used by `npm run order` and the dashboard. Contains no customer data.
import type { Thresholds } from '../../config/thresholds.ts';
import { ageMinutes, findDataProblems, findStatusProblems, isPlaced, paymentMethods } from '../checks/rules.ts';
import type { Order } from '../scapi/types.ts';

/** Integration fields worth showing, and the payment methods they apply to (none = all). */
const INTEGRATION_FIELDS: Array<{ label: string; attr: string; methods?: string[] }> = [
  { label: 'Adyen PSP reference', attr: 'c_Adyen_pspReference', methods: ['AdyenComponent', 'DW_APPLE_PAY'] },
  { label: 'Adyen last event', attr: 'c_Adyen_eventCode', methods: ['AdyenComponent', 'DW_APPLE_PAY'] },
  { label: 'PayPal transaction', attr: 'c_PP_API_TransactionID', methods: ['PayPal'] },
  { label: 'Global-e order number', attr: 'c_geOrderNumber', methods: ['GLOBALE'] },
  { label: 'TikTok order number', attr: 'c_as_order_number', methods: ['TikTok'] },
  { label: 'Signifyd case', attr: 'c_SignifydCaseID', methods: ['AdyenComponent', 'DW_APPLE_PAY', 'PayPal'] },
  { label: 'Signifyd decision', attr: 'c_SignifydPolicy', methods: ['AdyenComponent', 'DW_APPLE_PAY', 'PayPal'] },
  { label: 'Signifyd score', attr: 'c_SignifydFraudScore', methods: ['AdyenComponent', 'DW_APPLE_PAY', 'PayPal'] },
  { label: 'Vertex tax', attr: 'c_vertex_taxation_details' },
  { label: 'Klaviyo event sent', attr: 'c_KlaviyoEventTracked' },
];

/** Safe, useful values to show as-is; everything else shows only as present/missing. */
const SHOW_VALUE = new Set(['c_Adyen_eventCode', 'c_SignifydPolicy', 'c_SignifydFraudScore', 'c_KlaviyoEventTracked']);

export interface OrderSummary {
  orderNo: string;
  creationDate?: string;
  age: string;
  createdBy?: string;
  channelType?: string;
  lastModified?: string;
  statuses: Array<[string, string]>;
  orderTotal?: number;
  taxTotal?: number;
  currency?: string;
  payments: Array<{ method: string; cardType?: string; amount?: number; hasTransactionId: boolean }>;
  shipments: Array<{ id: string; method?: string; country?: string; hasTracking: boolean }>;
  /** required = the monitor's data check requires it for this order's payment method. */
  integrations: Array<{ label: string; value: string; missing: boolean; required: boolean }>;
  problems: string[];
  placed: boolean;
}

function find(order: Order, attr: string): unknown {
  const ok = (v: unknown) => v !== undefined && v !== null && v !== '';
  if (ok(order[attr])) return order[attr];
  for (const pi of order.paymentInstruments ?? []) {
    if (ok(pi[attr])) return pi[attr];
    if (ok(pi.paymentTransaction?.[attr])) return pi.paymentTransaction![attr];
  }
  return undefined;
}

export const fmtAge = (min: number) =>
  min >= 2880 ? `${(min / 1440).toFixed(1)} days` : min >= 120 ? `${(min / 60).toFixed(1)} h` : `${Math.round(min)} min`;

export function describeOrder(order: Order, now: Date, t: Thresholds): OrderSummary {
  const methods = paymentMethods(order);
  const placed = isPlaced(order, t);
  return {
    orderNo: order.orderNo,
    creationDate: order.creationDate,
    age: fmtAge(ageMinutes(order, now)),
    createdBy: order.createdBy,
    channelType: order.channelType,
    lastModified: order.lastModified,
    statuses: [
      ['Order', order.status ?? '-'],
      ['Export', order.exportStatus ?? '-'],
      ['Payment', order.paymentStatus ?? '-'],
      ['Shipping', order.shippingStatus ?? '-'],
      ['Confirmation', order.confirmationStatus ?? '-'],
      ...(order.externalOrderStatus ? [['External', order.externalOrderStatus] as [string, string]] : []),
    ],
    orderTotal: order.orderTotal,
    taxTotal: order.taxTotal,
    currency: order.currency,
    payments: (order.paymentInstruments ?? []).map((pi) => ({
      method: pi.paymentMethodId ?? '?',
      cardType: pi.paymentCard?.cardType,
      amount: pi.paymentTransaction?.amount,
      hasTransactionId: Boolean(pi.paymentTransaction?.transactionId),
    })),
    shipments: (order.shipments ?? []).map((s) => ({
      id: String(s.shipmentNo ?? s.shipmentId),
      method: s.shippingMethod?.id,
      country: s.shippingAddress?.countryCode,
      hasTracking: Boolean(s.trackingNumber || s.c_trackingURL),
    })),
    integrations: INTEGRATION_FIELDS.filter((f) => !f.methods || f.methods.some((m) => methods.includes(m))).map((f) => {
      const v = find(order, f.attr);
      const required =
        t.dataCompleteness.requiredOnEveryOrder.includes(f.attr) ||
        methods.some((m) => (t.dataCompleteness.requiredByPaymentMethod[m] ?? []).includes(f.attr));
      const value = v === undefined ? (required ? 'MISSING' : 'not set') : SHOW_VALUE.has(f.attr) ? String(v) : 'present';
      return { label: f.label, value, missing: v === undefined, required };
    }),
    problems: [...findStatusProblems(order, now, t), ...(placed ? findDataProblems(order, t) : [])],
    placed,
  };
}
