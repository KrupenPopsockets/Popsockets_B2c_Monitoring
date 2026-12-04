# PopPulse

PopPulse is a read-only monitor for PopSockets' SFCC production orders and storefront. Every 5 minutes it reads orders through the SCAPI Orders API (`checkout/orders/v1`, scope `sfcc.orders`) and runs a set of checks as Playwright tests. A failed check becomes an alert.

## Setup

```bash
npm install
cp .env.example .env      # fill in short code, org ID, site IDs, API client
npm run test:unit         # offline logic tests, no API calls
```

The API client needs **only** the read-only `sfcc.orders` scope. The monitor refuses to start with `sfcc.orders.rw`, and adds the tenant scope (`SALESFORCE_COMMERCE_API:<tenant>`) itself. Without the tenant scope, single-order lookups return 403.

## Run with Docker (every 5 minutes)

```bash
docker compose up -d --build   # start; rebuild after code changes
docker compose logs -f         # one line per run, plus any alerts
docker compose ps              # "healthy" = a run finished in the last 15 min
docker compose down            # stop
```

`state/` and `reports/` are shared with this folder:

- Run `npm run report` on your Mac to see the container's last run.
- `config/` is built into the images, not shared. After editing `config/thresholds.ts` or re-running discovery, rebuild with `docker compose up -d --build`.

**Limit:** on a laptop, nothing is checked while the Mac sleeps or is offline. For 24/7 monitoring, run the same image on an always-on host (Azure Container Apps job, a VM, Kubernetes).

## Dashboard: http://localhost:8080

Starts with `docker compose up -d` (or `npm run dashboard` without Docker). It refreshes every minute and is only reachable from this machine.

| Panel | Shows |
| --- | --- |
| Monitor health | Last run, runs in the last 24 h, and **gaps** (Mac asleep, Docker stopped) |
| Open issues | Failing checks with their orders. **Mark as known…** adds a note and greys the issue out |
| Checks | All checks: passing, failing or skipped (with the reason) |
| Storefront order flow | Orders per 30 min vs the usual for that weekday and hour (24 h / 7 days / 20 days) |
| Order pipeline | Waiting for export / stuck, export failed, exported but not shipped / late, orders with missing data |
| $0 orders | Storefront orders with a total of $0 or less in the last 5 days, cancelled ones left out: per-day count, then a table (25 per page) with the customer's email, coupon or promotion, payment method and statuses |
| Payment methods | Orders in the last 2 h vs usual, and the **last order** per method |
| Findings tracker | Problems the team is following up: status (open, investigating, known, fixed) and notes |

Click any order number, or use the lookup box, for that order's statuses, payment, integrations and verdict. This is a live, read-only SCAPI call.

**$0 orders:** each run adds the $0 orders it sees (last 3 h) to `state/zero-orders.json`, kept 5 days. `npm run zero-orders` backfills the past 5 days (`-- --days 2` for fewer); it reads every order in that period, so it takes a few minutes per day of orders. The file holds no customer data: the dashboard looks up each email live from SCAPI and keeps it in memory only. Because the page shows emails, keep the dashboard on 127.0.0.1, or put a login in front before hosting it.

Data: each run saves `state/snapshot.json` (redacted orders) and appends to `reports/metrics.jsonl` and `reports/runs.jsonl`, both kept for 20 days. Findings live in `state/findings.json`.

## Storefront journeys (browser checks)

A third container, `storefront-monitor`, opens www.popsockets.com in Chromium every 15 minutes (at :02, :17, :32, :47) and runs two journeys:

| Journey | Steps | If it fails 2 runs in a row |
| --- | --- | --- |
| Shopper journey | Home page → random category from the header menu → random product (skips ones that can't be added, up to 3 tries) → add to cart → mini cart → checkout page | Warning: likely that product or category |
| Known product | Fixed product (`config/storefront.ts`) → add to cart → mini cart → checkout page | **Critical**: the shop itself is likely broken |

**Safe on production:**
- It never types an email, address, login or card, and never places an order. It stops when the checkout page has loaded, and checks the email field there is still empty.
- **Safety guard** ([src/storefront/guard.ts](src/storefront/guard.ts), unit-tested): any call that would place an order, submit checkout data, log in or subscribe is blocked, and the journey fails.
- Klaviyo, ad pixels, analytics and server-side trackers (Converge, `tracker.`/`biofv.popsockets.com`, Einstein activity) are blocked, so the monitor doesn't show up as a visitor.
- The browser adds `PopSocketsSyntheticMonitor/1.0` to its user agent.
- What it still does on the shop: one add to cart per journey, in a new anonymous basket that SFCC expires.

**Self-contained:** everything is in this project, so the image runs on any host.

- **Tests:** `tests/storefront/` (`shop.ts` = the steps and page locators, `fixtures.ts` = browser setup and guard, `journeys.spec.ts`).
- **Settings:** [config/storefront.ts](config/storefront.ts) has the shop URL, known product, Global-e US cookies and user-agent tag. It is built into the image, so rebuild (`docker compose up -d --build`) after editing it.
- **Playwright config:** `playwright.storefront.config.ts`. `Dockerfile.storefront` uses the Playwright image of the same version as `@playwright/test` in package.json (1.65.1). Change both together.
- **Results:**
  - each run → `reports/storefront-runs.jsonl` (20 days)
  - screenshot and trace of each failure → `reports/storefront/failures/` (last 50)
- **Dashboard:** the **Storefront** panel shows:
  - a combined verdict with the order checks
  - per-step times against the usual time (amber when more than twice as slow)
  - recent runs with links to the screenshot and trace. Open a trace with `npx playwright show-trace <file>`.
- **By hand:**
  - `npm run storefront -- --once` runs it the way the container does, and records the run.
  - `npx playwright test --config=playwright.storefront.config.ts` runs it without recording (add `--headed` to watch).
- **Next steps** (email, address, payment page, registered user) need team approval first: see TASKS.md.

| Browser check | Order checks | Verdict |
| --- | --- | --- |
| Known product fails | Orders dropped | Shop looks down (critical) |
| Passes | Orders dropped | Shop works up to checkout: look at payment and order creation (critical) |
| Known product fails | Normal | One page or the check itself (warning) |
| Passes | Normal | Healthy |

## How to find out an order has a problem

0. **Dashboard:** http://localhost:8080, as above.
1. **Alerts:** Teams once `TEAMS_WEBHOOK_URL` is set and `ALERTS_ENABLED=true`. Until then they print in `docker compose logs` as `[alert dry-run]`. Each alert names the check and the order numbers.
2. **Run report:** `npm run report` opens the last run in a browser. Red = failing check; click one for the full list of orders.
3. **What is failing right now:** `state/alert-state.json`. **Run history:** `reports/runs.jsonl` (one line per run).
4. **One order in detail:**

   ```bash
   npm run order -- PSA3148434              # statuses, payment, integrations, monitor verdict
   npm run order -- PSA3148434 PSA3148105   # several
   npm run order -- PSA3148434 --json       # plus the full order, personal data redacted
   ```

   Then open the order in Business Manager (Merchant Tools → Ordering → Orders) and read its **Notes** for the export, Adyen and Signifyd history.

## The checks

| Check | Severity | Fails when |
| --- | --- | --- |
| SCAPI reachable | critical | Token or Orders API fails (all other checks are skipped) |
| Orders have not stopped | critical | No storefront order for longer than chance explains at this hour (under a 1 in 10,000 chance): about 10 min at busy hours, 30+ min at the quietest |
| Orders are arriving | critical | 0 storefront orders in 30 min when the baseline expects ≥ 5 (backstop) |
| Order volume not abnormally low | warning | < 25% of baseline when ≥ 12 are expected |
| Every usual payment method is taking orders | critical | A method with ≥ 1% share has 0 orders in 2 h while ≥ 5 are expected |
| No orders stuck in "ready for export" | critical | `status=new`, `export=ready` for > 60 min (normal is ~5–10 min) |
| No orders with export status "failed" | critical | Any in the last 7 days |
| Exported orders ship on time | warning | Exported, not shipped after 7 days |
| Recent placed orders have complete data | warning | Missing email, items, shipping, payment, transaction ID, or required integration fields (Adyen, Signifyd, Vertex, Global-e, TikTok) |

Limits live in `config/thresholds.ts`, with the reasoning from discovery. Quiet hours are not judged: when too few orders are expected, the volume and payment checks pass without alerting.

## Discovery (baseline and thresholds)

```bash
npm run discover                  # fetch 14 days (~30 min), build report + baseline + redacted cache
npm run discover -- --from-cache  # rebuild report + baseline from the cache in seconds
npm run discover -- --samples 5   # also save redacted sample orders
```

Output: `reports/discovery-<date>.md` and `config/baseline.json`. The report's **"First and last order per payment method"** table shows methods that have stopped. Re-run it after a payment change: it sets the payment-method shares.

**The usual order counts update themselves.** Every run records orders per UTC hour in `state/order-counts.json`. "Usual" for a weekday and hour is the median of that hour over the last 4 weeks, so one odd week does not move it. Hours with fewer than 2 weeks of history use `config/baseline.json`. Sale days and holidays go in `learnedBaseline.excludeDays` in `config/thresholds.ts`.

```bash
npm run baseline:seed               # fill state/order-counts.json with the last 28 days (discovery cache + SCAPI)
```

Run it once on a new host, or after the monitor was off for more than a few days.

## Alerts

With `ALERTS_ENABLED=false` (the default), alerts only print. For Teams: in the channel, choose Workflows → "Post to a channel when a webhook request is received". Put the URL in `TEAMS_WEBHOOK_URL` and set `ALERTS_ENABLED=true`.

Each problem alerts once, repeats every `ALERT_REPEAT_MINUTES` (default 60) while it is still failing, and sends "resolved" when it clears. Alerts carry order numbers only, never customer data.

## Layout

```
config/thresholds.ts        alert limits (with the discovery reasoning)
config/baseline.json        generated by discovery (fallback for the learned baseline)
src/scapi/                  SCAPI token + Orders API client
src/checks/rules.ts         check logic (pure, unit-tested)
src/alerts/                 Playwright reporter, alert state, Teams sender
src/redact.ts               strips personal data before anything is written
tests/monitor/              the checks
tests/unit/                 offline tests
src/storefront/results.ts   storefront journey results + alert rule (pure, unit-tested)
src/storefront/guard.ts     storefront safety guard: blocked hosts and forbidden calls (unit-tested)
tests/storefront/           storefront journeys (browser, playwright.storefront.config.ts)
config/storefront.ts        shop URL, known product, Global-e cookies
scripts/scheduler.ts        5-minute loop (the container's main process)
scripts/storefront-scheduler.ts  15-minute browser journeys (storefront-monitor container)
scripts/order.ts            single-order lookup
scripts/zero-orders.ts      backfill $0 orders for past days
src/orders/zero.ts          $0 order list (pure, unit-tested)
scripts/discover.ts         discovery / baseline
scripts/seed-order-counts.ts  seed the learned baseline (npm run baseline:seed)
```

## Known limits

- SCAPI order search only returns placed orders (never `created`/`failed`), so payment declines and abandoned checkouts are not visible here.
- One SCAPI search returns at most 10,000 orders. Discovery splits larger ranges by day.
- "Stuck" time is measured from order creation, because SCAPI does not say when an order entered a status.
- SCAPI has no job-history endpoint, so job health is seen only through its effect (stuck orders).
