// Offline tests for the $0 order list. Run: npm run test:unit
import { expect, test } from '@playwright/test';
import { findZeroOrders, mergeZeroOrders, type ZeroOrder } from '../../src/orders/zero.ts';
import type { Order } from '../../src/scapi/types.ts';

const now = new Date('2026-12-02T12:00:00Z');
const order = (orderNo: string, orderTotal: number | undefined, extra: Partial<Order> = {}): Order => ({
  orderNo,
  orderTotal,
  creationDate: '2026-12-02T09:14:55Z',
  status: 'new',
  paymentStatus: 'paid',
  currency: 'USD',
  customerInfo: { email: 'someone@example.com' },
  ...extra,
});

test.describe('$0 orders', () => {
  test('picks orders at $0 or less, with their coupons and promotions, and no email', () => {
    const found = findZeroOrders(
      'AMER',
      [
        order('A1', 0, {
          couponItems: [{ code: 'D50-2LXK' }],
          orderPriceAdjustments: [{ promotionId: '$50-CS-031826', couponCode: 'D50-2LXK' }],
          productItems: [{ productId: 'p1', quantity: 2, priceAdjustments: [{ promotionId: 'free-grip' }] }],
          paymentInstruments: [{ paymentMethodId: 'GIFT_CERTIFICATE' }],
        }),
        order('A2', -0.01),
        order('A3', 19.99),
        order('A4', undefined),
      ],
      now,
    );
    expect(found.map((z) => z.orderNo)).toEqual(['A1', 'A2']);
    expect(found[0]).toMatchObject({
      siteId: 'AMER',
      total: 0,
      coupons: ['D50-2LXK'],
      promotions: ['$50-CS-031826', 'free-grip'],
      paymentMethods: ['GIFT_CERTIFICATE'],
      items: 2,
    });
    expect(JSON.stringify(found)).not.toContain('@');
  });

  test('merging keeps one entry per order with the latest statuses, newest first, and drops old ones', () => {
    const z = (orderNo: string, createdAt: string, status = 'new') => ({ orderNo, siteId: 'AMER', createdAt, status }) as ZeroOrder;
    const merged = mergeZeroOrders(
      [z('OLD', '2026-11-01T00:00:00Z'), z('B1', '2026-12-01T10:00:00Z'), z('B2', '2026-12-02T08:00:00Z')],
      [z('B1', '2026-12-01T10:00:00Z', 'completed')],
      now,
      20,
    );
    expect(merged.map((m) => `${m.orderNo}:${m.status}`)).toEqual(['B2:new', 'B1:completed']);
  });
});
