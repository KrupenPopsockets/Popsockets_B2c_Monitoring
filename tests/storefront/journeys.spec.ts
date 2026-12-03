// Storefront journeys: browser checks of the live shop, run every 15 minutes by
// scripts/storefront-scheduler.ts (npx playwright test --config=playwright.storefront.config.ts).
//
// Safe on production: they never type an email, address, login or card, and never place an order.
// They stop once the checkout page has loaded. See fixtures.ts for the network safety guard.
//
// The part of each title before ":" is the journey's name and alert key on the dashboard
// ("Known product" → storefront:known-product, which alerts as critical). Keep them stable.
import { test } from './fixtures.ts';

test('Shopper journey: home, random category, random product, cart, checkout', async ({ shop }) => {
  await shop.openHomePage();
  const products = await shop.openRandomCategory();
  await shop.openRandomProduct(products);
  const added = await shop.addToCart();
  await shop.verifyMiniCart(added);
  await shop.goToCheckout();
  await shop.verifyCheckoutPage();
});

test('Known product: product page, cart, checkout', async ({ shop }) => {
  await shop.openKnownProduct();
  const added = await shop.addToCart();
  await shop.verifyMiniCart(added);
  await shop.goToCheckout();
  await shop.verifyCheckoutPage();
});
