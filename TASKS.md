# Tasks

## Parked (after the testing phase)

- [ ] **Teams webhook alerts.** Create a Workflows webhook in the alerts channel, set `TEAMS_WEBHOOK_URL`, run `npm run alert:test`, set `ALERTS_ENABLED=true`, then `docker compose up -d --force-recreate`. The code is ready (see README "Alerts").
- [ ] **Daily "monitor is alive" summary.** A morning Teams card: runs in the last 24 h (and gaps), open issues, order count, payment-method status. Needs the webhook first.

## Storefront journeys (browser checks of www.popsockets.com)

Self-contained in this project (`tests/storefront`, `config/storefront.ts`), so it runs on any host. Never places an order; a network guard blocks order, login and subscribe calls, and Klaviyo and trackers are blocked.

**Phase 1: no approval needed** (no email, address, login or card typed). Done 2026-12-02.
- [x] Home → random category (from the header menu) → random product → add to cart → mini cart → checkout page loads. Skips products that can't be added, up to 3 tries.
- [x] Fixed known-good product in the same run, to tell a product problem from a site problem.
- [x] Per step: page loads, key element visible, time taken, server errors (5xx), screenshot + trace on failure.
- [x] Browser identifies itself (`PopSocketsSyntheticMonitor` added to the user agent); analytics hosts blocked.
- [x] Third container runs it every 15 min; results kept 20 days; alert only after 2 failed runs in a row.
- [x] Dashboard "Storefront" panel, plus a combined verdict with the order monitor.
- [ ] Watch for a few days: how often the shopper journey passes only on retry, and which step.
- [x] Moved the journeys into this project (2026-12-02), so hosting needs only this repo and no access to the private `popsocket_base` package.
- [ ] Ask the team: also block Monetate (A/B tests and personalisation still count monitor visits)? Signifyd device fingerprinting and Yotpo still load too (harmless: no order is placed).

**Phase 2: needs team approval** (ask: marketing, IT/eCDN, Smarty owner)
- [ ] Dedicated monitor email excluded from Klaviyo; guest flow fills email + address, reaches the payment page, checks the Adyen card form and PayPal button load. Never types a card, never places the order.
- [ ] Dedicated registered test account (no saved card); registered flow logs in, empties the cart first, same steps.
- [ ] Smarty quota OK for ~190 lookups/day.
- [ ] eCDN/WAF allows the monitor's user agent.
- [ ] Global-e flow (UK visitor) once the US flows are stable.

**Found while exploring (2026-12-02):** `https://www.popsockets.com/en-us/` answers HTTP 404 with the "There was an error!" page (the QA storefront project's `URL`). The real home page is `/` or `/en-us/home`. Check whether any links or ads point to `/en-us/`.

## Findings to follow up with the team (from discovery and live runs, 2026-11-30)

The live list, with status and notes, is the **Findings tracker** on the dashboard (http://localhost:8080). It started from this list.
- [ ] **Update (Dec 1):** the stuck "ready for export" orders are not only Global-e. At 08:28 UTC, 17 orders were stuck 2–13 h across all payment methods, while most orders still exported normally.

- [ ] **Apple Pay:** no `DW_APPLE_PAY` (Adyen) orders since 2026-11-18 05:01 UTC. It ran for only 24 h after the Braintree → Adyen switch on Nov 17.
- [ ] **Braintree retired?** `ApplePay` and `CREDIT_CARD` have had no orders since 2026-11-17 05:05 UTC. Confirm, then keep them in `paymentMix.ignore`.
- [ ] **Global-e orders stuck in "ready for export":** PSA3148434, PSA3148105 (created Nov 29).
- [ ] **Exported but not shipped after 7+ days:** PSA3113628, PSA3100466.
- [ ] **Negative order totals:** 9 orders at −0.01 / −0.02 in 14 days (likely rounding).
- [ ] **No Signifyd case:** about 1 Adyen order per day has no `c_SignifydCaseID`.
- [ ] **Paid orders with no payment instrument:** 16 in 14 days.
- [ ] **$0 orders (dashboard panel, from 2026-12-02):** 210 storefront orders at $0 or less in 5 days (Nov 27 – Dec 2, about 1.8% of 11,555). 128 completed or open, 82 cancelled; 129 have no payment method (fully covered by coupons, e.g. `$40-CS-031826`, `$50-CS-031826`). 48 have small negative totals (−$0.01 to −$3.50), mostly cancelled. Ask: are the customer-service coupons expected at this volume, and are the negative totals a known rounding issue? (TikTok imports are also $0 in SFCC, 240 in 5 days; hidden by default.)

## Housekeeping

- [ ] Rotate the SCAPI client secret (it was shared in a chat).
- [ ] Re-run `npm run discover` around mid-December, so the baseline no longer includes Black Friday.
- [ ] Find an always-on host for the container (e.g. an Azure Container Apps job).
