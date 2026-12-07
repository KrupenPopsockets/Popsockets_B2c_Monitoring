// What a shopper does on www.popsockets.com, as steps the dashboard times one by one.
// Keep the step titles stable: the dashboard charts each step's time by its title.
//
// SAFE ON PRODUCTION: nothing here types into a form. It stops once the checkout page has loaded
// (and checks the email field there is still empty). fixtures.ts also blocks, at the network level,
// any request that would send customer data, log in, subscribe or place an order.
import { expect, test, type Locator, type Page, type Response } from '@playwright/test';
import { STOREFRONT } from '../../config/storefront.ts';

/** How many categories / products to try before giving up (some are empty or can't be added). */
const MAX_TRIES = 3;
/** Top-level categories (e.g. /en-us/grips) are picked more often than collections. */
const TOP_LEVEL_SHARE = 0.6;
/** Header links that are not product listing pages. */
const NOT_A_CATEGORY = /\/(p|pages|login|account|cart|checkout|home|search|custom)(\/|$|\.)/i;

export type ListedProduct = { pid: string; url: string };
export type AddedProduct = { pid: string; name: string; price: number };

const goto = { waitUntil: 'domcontentloaded', timeout: 60_000 } as const;

function shuffle<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

/** Shown on the dashboard (category picked, product picked, …). */
function note(type: string, description: string) {
  test.info().annotations.push({ type, description });
}

async function visibleWithin(locator: Locator, ms: number): Promise<boolean> {
  return locator.waitFor({ state: 'visible', timeout: ms }).then(
    () => true,
    () => false,
  );
}

/** "$19.99" → 19.99 */
const price = (text: string | null) => Number.parseFloat((text ?? '').replace(/[^0-9.-]/g, '')) || 0;

const pathDepth = (url: string) => new URL(url).pathname.split('/').filter(Boolean).length;

export class Shop {
  private readonly base = new URL(STOREFRONT.url);
  /** Categories not tried yet, in random order (set by openRandomCategory). */
  private categoryQueue: string[] = [];

  // Page-wide
  private readonly errorPage: Locator;
  private readonly header: Locator;
  private readonly headerLinks: Locator;
  private readonly mainContent: Locator;
  // Category page
  private readonly productGrid: Locator;
  private readonly productTiles: Locator;
  // Product page
  private readonly productDetail: Locator;
  private readonly productName: Locator;
  private readonly addToCartBtn: Locator;
  private readonly spinner: Locator;
  // Mini cart
  private readonly miniCartOpened: Locator;
  private readonly miniCart: Locator;
  private readonly miniCartButton: Locator;
  private readonly miniCartCheckoutBtn: Locator;
  // Checkout
  private readonly guestEmail: Locator;
  // Popups
  private readonly globalEWelcome: Locator;
  private readonly globalEWelcomeClose: Locator;
  private readonly customKitHeading: Locator;
  private readonly noThanksBtn: Locator;
  private readonly addonPopover: Locator;
  private readonly addonPopoverClose: Locator;
  private readonly quickView: Locator;
  private readonly checkoutOffer: Locator;
  private readonly checkoutOfferDecline: Locator;

  constructor(private readonly page: Page) {
    this.errorPage = page.getByText('There was an error!');
    this.header = page.locator('header').first();
    this.headerLinks = page.locator('header a[href]');
    this.mainContent = page.locator('#maincontent');

    this.productGrid = page.locator('.product-grid').first();
    this.productTiles = page.locator('.product-grid .product[data-pid]');

    this.productDetail = page.locator('div.product-detail');
    // Desktop and mobile layouts both render these; only one is visible.
    this.productName = this.productDetail.locator('h1.product-name').filter({ visible: true }).first();
    this.addToCartBtn = page.locator('#qty-cart-container button.add-to-cart').filter({ visible: true }).first();
    this.spinner = page.locator('div.spinner, div.veil .underlay').first();

    this.miniCartOpened = page.locator('button.minicart-link.flyout-active');
    this.miniCart = page.locator('#mini-cart-container');
    this.miniCartButton = page.locator('button.minicart-link');
    this.miniCartCheckoutBtn = this.miniCart.locator('a.checkout-btn').filter({ visible: true }).first();

    this.guestEmail = page.locator('#email-guest');

    this.globalEWelcome = page.locator('#globaleWelcomeModal');
    this.globalEWelcomeClose = page.locator('#closeWelcomeModal');
    this.customKitHeading = page.getByText(/Complete Your Custom .* Kit/).first();
    this.noThanksBtn = page.getByText('No Thanks', { exact: true }).filter({ visible: true }).first();
    this.addonPopover = page.locator('div.addon-popover__content');
    this.addonPopoverClose = page.locator('button.addon-popover__close-btn');
    this.quickView = page.locator('div.modal-dialog.quick-view-dialog');
    // "Wait! Add one more at checkout-only prices" popup, shown over the open mini cart.
    this.checkoutOffer = page.getByText(/add one more at checkout-only prices/i).filter({ visible: true }).first();
    this.checkoutOfferDecline = page.getByText(/no thanks, i.m good for now/i).filter({ visible: true }).first();
  }

  // ---------- steps ----------

  async openHomePage() {
    await test.step('Home page', async () => {
      // The site root, where most visitors land (the /en-us locale path itself answers 404).
      await this.open(`${this.base.origin}/`, 'Home page');
      await expect(this.header).toBeVisible();
      await expect(this.mainContent).toBeVisible();
    });
  }

  /** A random category from the header menu. Tries another if it has no products. */
  async openRandomCategory(): Promise<ListedProduct[]> {
    return test.step('Category page', async () => {
      const links = await this.categoryLinks();
      expect(links.length, 'Category links in the header menu').toBeGreaterThan(0);
      // Top level = one path segment under the locale: /en-us/grips, not /en-us/new-and-featured/miffy
      const topLevel = links.filter((u) => pathDepth(u) === pathDepth(STOREFRONT.url) + 1);
      note('Menu categories', `${links.length} links, ${topLevel.length} top level`);
      const pool = topLevel.length && Math.random() < TOP_LEVEL_SHARE ? topLevel : links;
      // The rest stay queued: the product step moves on to the next one if no product here can be added.
      this.categoryQueue = shuffle(pool);
      return this.productsFromNextCategory();
    });
  }

  /**
   * Random products until one can be added to the cart. Some pages have no standard "Add to cart"
   * button (sold out, "Complete Your Kit" bundles, custom products): those are skipped. If none of
   * MAX_TRIES products in the category can be added, the next category is tried (MAX_TRIES in all).
   */
  async openRandomProduct(products: ListedProduct[]) {
    await test.step('Product page', async () => {
      const tried: string[] = [];
      let list = products;
      for (let category = 1; ; category++) {
        for (const product of shuffle(list).slice(0, MAX_TRIES)) {
          tried.push(product.pid);
          await this.open(product.url, 'Product page');
          await expect(this.productDetail).toBeVisible();
          await expect(this.productName).toBeVisible();
          if (await this.canAddToCart(8000)) {
            note('Product', `${product.pid} ${new URL(product.url).pathname}`);
            return;
          }
          note('Skipped product', `${product.pid}: no "Add to cart" button that can be used`);
        }
        if (category >= MAX_TRIES) break;
        list = await this.productsFromNextCategory();
      }
      throw new Error(`None of ${tried.length} products in ${MAX_TRIES} categories could be added to the cart: ${tried.join(', ')}`);
    });
  }

  /** Opens the next queued category that lists products (up to MAX_TRIES). */
  private async productsFromNextCategory(): Promise<ListedProduct[]> {
    const tried: string[] = [];
    for (let url = this.categoryQueue.shift(); url && tried.length < MAX_TRIES; url = this.categoryQueue.shift()) {
      tried.push(new URL(url).pathname);
      await this.open(url, 'Category page');
      const products = await this.listedProducts();
      if (products.length) {
        note('Category', `${new URL(url).pathname} (${products.length} products on the first page)`);
        return products;
      }
      note('Skipped category', `${new URL(url).pathname}: no products`);
    }
    throw new Error(`No products in ${tried.length} categories tried: ${tried.join(', ')}`);
  }

  /** The known-good product (config/storefront.ts): tells a product problem from a site problem. */
  async openKnownProduct() {
    await test.step('Product page', async () => {
      const { id, path } = STOREFRONT.knownProduct;
      await this.openProduct(`${STOREFRONT.url}${path}`);
      expect(await this.canAddToCart(), `Known product ${id} can be added to the cart`).toBeTruthy();
      note('Product', `${id} ${path}`);
    });
  }

  async addToCart(): Promise<AddedProduct> {
    return test.step('Add to cart', async () => {
      await this.page.waitForLoadState('load', { timeout: 60_000 });
      const added = await this.productOnPage();
      await this.addToCartBtn.scrollIntoViewIfNeeded();
      await this.addToCartBtn.click();
      if (await visibleWithin(this.spinner, 3000)) await this.spinner.waitFor({ state: 'hidden', timeout: 45_000 });
      await this.declineUpsell();
      await this.miniCartOpened.waitFor({ state: 'visible', timeout: 15_000 });
      return added;
    });
  }

  /** The added product is in the mini cart with its name, quantity 1 and the product page's price. */
  async verifyMiniCart(added: AddedProduct) {
    await test.step('Mini cart', async () => {
      await this.openMiniCart();
      // The free bonus product ("Mystery Adhesive PopGrip") is skipped.
      const row = this.miniCart
        .locator('.product-line-item:not(.bonus-product), .card-body.product-info:not(.bonus-product)')
        .filter({ has: this.page.locator(`a.line-item-name[href*="/${added.pid}.html"]`) })
        .filter({ visible: true })
        .first();
      await expect(row, `Product ${added.pid} in the mini cart`).toBeVisible({ timeout: 30_000 });
      const nameLink = row.locator('a.line-item-name').first();
      const name = (await nameLink.getAttribute('title')) ?? (await nameLink.getAttribute('aria-label'))?.replace(/^product title\s*/i, '') ?? '';
      const qtyCount = row.locator('.qty-card-quantity-count').first();
      const qtySelect = row.locator('select.quantity').first();
      const quantity = (await qtyCount.count())
        ? Number.parseInt((await qtyCount.textContent()) ?? '', 10)
        : (await qtySelect.count())
          ? Number.parseInt(await qtySelect.inputValue(), 10)
          : 1;
      const lineTotal = price(await row.locator('.line-item-total-price-amount').first().textContent());

      expect(name.replace(/\s+/g, ' ').trim(), 'Mini cart product name').toBe(added.name);
      expect(quantity, 'Mini cart quantity').toBe(1);
      expect(lineTotal, 'Mini cart price').toBe(added.price);
    });
  }

  async goToCheckout() {
    await test.step('Go to checkout', async () => {
      await this.openMiniCart();
      // The "checkout-only prices" popup can open over the mini cart, before or after the checkout
      // click. Declining it may itself carry on to checkout; if not, click Checkout (again).
      for (let attempt = 1; attempt <= 3; attempt++) {
        if (await this.closeCheckoutOffer(attempt === 1 ? 3000 : 0)) {
          if (await this.reachedCheckout(10_000)) break;
        }
        await this.openMiniCart();
        await this.clickMiniCartCheckout();
        if (await this.reachedCheckout(5000)) break;
      }
      await this.declineUpsell();
    });
  }

  /** The browser is on (or navigating to) the checkout page within ms. */
  private async reachedCheckout(ms: number): Promise<boolean> {
    return this.page.waitForURL(/\/checkout/, { waitUntil: 'commit', timeout: ms }).then(
      () => true,
      () => false,
    );
  }

  private async clickMiniCartCheckout() {
    // An invisible Monetate cross-sell link sits on top of the button and swallows real clicks,
    // so trigger the button's own click handler.
    await this.miniCartCheckoutBtn.scrollIntoViewIfNeeded();
    await this.miniCartCheckoutBtn.evaluate((el: HTMLElement) => el.click());
  }

  /** Closes the "Wait! Add one more at checkout-only prices" popup if it shows within waitMs. */
  private async closeCheckoutOffer(waitMs: number): Promise<boolean> {
    const shown = waitMs ? await visibleWithin(this.checkoutOfferDecline, waitMs) : await this.checkoutOfferDecline.isVisible();
    if (!shown) return false;
    await this.checkoutOfferDecline.click();
    await this.checkoutOffer.waitFor({ state: 'hidden', timeout: 10_000 });
    note('Popup closed', 'Checkout-only prices offer ("No thanks, I’m good for now")');
    return true;
  }

  /** The checkout page has loaded and shows the guest email field, still empty. The journey ends here. */
  async verifyCheckoutPage() {
    await test.step('Checkout page', async () => {
      await this.page.waitForURL(/\/checkout/, { timeout: 60_000 });
      await this.verifyNotErrorPage();
      const email = this.guestEmail.filter({ visible: true }).first();
      await expect(email, 'Guest email field on the checkout page').toBeVisible();
      await expect(email, 'Nothing was typed into the checkout form').toHaveValue('');
    });
  }

  // ---------- helpers ----------

  private async open(url: string, what: string): Promise<Response | null> {
    const response = await this.page.goto(url, goto);
    expect(response?.status() ?? 0, `${what} HTTP status (${url})`).toBeLessThan(400);
    await this.closeGlobalEWelcome();
    await this.verifyNotErrorPage();
    return response;
  }

  private async openProduct(url: string) {
    await this.open(url, 'Product page');
    await expect(this.productDetail).toBeVisible();
    await expect(this.productName).toBeVisible();
    await expect(this.addToCartBtn).toBeVisible();
  }

  private async verifyNotErrorPage() {
    await expect(this.errorPage, `${this.page.url()} shows the "There was an error!" page`).toHaveCount(0);
  }

  /** Category (listing page) links in the header menu under the locale path, as absolute URLs. */
  private async categoryLinks(): Promise<string[]> {
    const localePath = this.base.pathname.replace(/\/$/, '');
    const hrefs = await this.headerLinks.evaluateAll((links) => links.map((a) => (a as HTMLAnchorElement).href));
    const urls = new Set<string>();
    for (const href of hrefs) {
      let url: URL;
      try {
        url = new URL(href);
      } catch {
        continue;
      }
      if (url.origin !== this.base.origin || !url.pathname.startsWith(`${localePath}/`)) continue;
      if (NOT_A_CATEGORY.test(url.pathname.slice(localePath.length))) continue;
      urls.add(`${url.origin}${url.pathname}`);
    }
    return [...urls];
  }

  /** Products in the category grid, with absolute product page URLs. Empty when the page has no grid. */
  private async listedProducts(): Promise<ListedProduct[]> {
    await this.productGrid.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => undefined);
    const products = await this.productTiles.evaluateAll((tiles) =>
      tiles.map((tile) => ({
        pid: tile.getAttribute('data-pid') ?? '',
        url: tile.querySelector<HTMLAnchorElement>('a[href*="/p/"]')?.href ?? '',
      })),
    );
    const seen = new Set<string>();
    return products.filter((p) => p.pid && p.url && !seen.has(p.pid) && seen.add(p.pid));
  }

  /**
   * The button is shown, enabled and says "Add to cart" (not "Notify me", "Sold out", …).
   * @param waitMs - how long to wait for the button to appear.
   */
  private async canAddToCart(waitMs = 0): Promise<boolean> {
    if (waitMs && !(await visibleWithin(this.addToCartBtn, waitMs))) return false;
    if (!(await this.addToCartBtn.isVisible()) || !(await this.addToCartBtn.isEnabled())) return false;
    return /add to cart/i.test((await this.addToCartBtn.textContent()) ?? '');
  }

  /** Product id, name and price, from the add-to-cart button's analytics data. */
  private async productOnPage(): Promise<AddedProduct> {
    const data = JSON.parse((await this.addToCartBtn.getAttribute('data-gtmdata')) ?? '{}') as {
      variantid?: string;
      name?: string;
      price?: string;
    };
    return {
      pid: data.variantid ?? (await this.addToCartBtn.getAttribute('data-pid')) ?? '',
      name: (data.name ?? '').replace(/\s+/g, ' ').trim(),
      price: price(data.price ?? '0'),
    };
  }

  private async openMiniCart() {
    if (!(await this.miniCart.isVisible())) await this.miniCartButton.first().click();
    await expect(this.miniCart).toBeVisible();
  }

  private async closeGlobalEWelcome() {
    if (await visibleWithin(this.globalEWelcome, 2000)) {
      await this.globalEWelcomeClose.click();
      await this.globalEWelcome.waitFor({ state: 'hidden', timeout: 10_000 });
    }
  }

  /** Declines the upsell shown after add to cart or after clicking checkout. */
  private async declineUpsell() {
    if (await visibleWithin(this.customKitHeading, 3000)) {
      await this.noThanksBtn.click();
      await this.customKitHeading.waitFor({ state: 'hidden', timeout: 10_000 });
    } else if (await this.addonPopover.isVisible()) {
      await this.addonPopoverClose.click();
    } else if (await this.quickView.isVisible()) {
      await this.quickView.getByRole('button', { name: 'No Thanks' }).first().click();
    }
  }
}
