// Network rules for the storefront journeys (used by tests/storefront/fixtures.ts, unit-tested).

/**
 * Hosts whose requests are dropped (the host and any subdomain), so the monitor never shows up as a
 * visitor in marketing, analytics or personalisation tools. Klaviyo is blocked as a whole: nothing
 * can reach it from these runs.
 */
export const BLOCKED_HOSTS = [
  'klaviyo.com',
  'googletagmanager.com',
  'google-analytics.com',
  'doubleclick.net',
  'clarity.ms',
  'cloudflareinsights.com',
  'gladly.com',
  'richpanel.com',
  'analytics.tiktok.com',
  'connect.facebook.net',
  'ct.pinterest.com',
  's.pinimg.com',
  'bat.bing.com',
  'applovin.com',
  'axon.ai',
  'attn.tv',
  'bidr.io',
  // Attribution and server-side tracking (these can forward events on to ad and email platforms)
  'runconverge.com',
  'biofv.popsockets.com',
  'tracker.popsockets.com',
  // Salesforce Einstein shopper activity, so the monitor does not skew recommendations
  'p.cquotient.com',
  'globale-analytics-sdk.global-e.com',
];

/**
 * Storefront calls that would send customer data, log in, subscribe or place an order
 * (SFCC controllers such as CheckoutServices-PlaceOrder). The journeys type nothing, so they never
 * make them. If one is attempted anyway, it is blocked and the journey fails: a change to the
 * journeys or the site cannot quietly start creating orders, accounts or subscriptions.
 */
const FORBIDDEN_PATH =
  /(Submit(Shipping|Payment|Registration|Customer)|PlaceOrder|Login|Subscribe|Newsletter|Register|PasswordReset|Adyen-|PayPal-)/i;

export const isBlockedHost = (host: string) => BLOCKED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));

/** True for a write (non-GET) to the shop that the journeys must never make. */
export function isForbiddenShopRequest(method: string, url: URL, shopHost: string): boolean {
  return url.hostname === shopHost && method.toUpperCase() !== 'GET' && FORBIDDEN_PATH.test(url.pathname);
}
