// Browser setup for the storefront journeys, including the production safety guard
// (rules in src/storefront/guard.ts).
import { expect, test as base } from '@playwright/test';
import { STOREFRONT } from '../../config/storefront.ts';
import { isBlockedHost, isForbiddenShopRequest } from '../../src/storefront/guard.ts';
import { Shop } from './shop.ts';

export const test = base.extend<{ shop: Shop; guard: void }>({
  shop: async ({ page }, use) => {
    await use(new Shop(page));
  },

  guard: [
    async ({ context, page }, use, testInfo) => {
      const shopHost = new URL(STOREFRONT.url).hostname;
      const cookieDomain = `.${shopHost.replace(/^www\./, '')}`;
      await context.addCookies(
        Object.entries(STOREFRONT.cookies).map(([name, value]) => ({ name, value, domain: cookieDomain, path: '/' })),
      );

      // Marketing and analytics are dropped; order, login and subscribe calls are dropped AND fail the journey.
      const forbidden: string[] = [];
      await context.route('**/*', (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (isBlockedHost(url.hostname)) return route.abort();
        if (isForbiddenShopRequest(request.method(), url, shopHost)) {
          forbidden.push(`${request.method()} ${url.pathname}`);
          return route.abort();
        }
        return route.continue();
      });

      // A 5xx alone does not fail the journey: the dashboard shows the count.
      const serverErrors: string[] = [];
      page.on('response', (response) => {
        const url = new URL(response.url());
        if (response.status() >= 500 && url.hostname === shopHost) serverErrors.push(`${response.status()} ${url.pathname}`);
      });

      await use();

      testInfo.annotations.push({
        type: 'Server errors',
        description: serverErrors.length ? `${serverErrors.length}: ${[...new Set(serverErrors)].slice(0, 5).join(', ')}` : '0',
      });
      expect(forbidden, 'Safety guard blocked calls that would send customer data or place an order').toEqual([]);
    },
    { auto: true },
  ],
});
