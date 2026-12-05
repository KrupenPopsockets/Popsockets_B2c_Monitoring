# PopPulse — Technical Guide

As of 2026-12-05. Shared copy: [Claude Docs](https://claude.ai/artifact/Bhx3kKcNM6ys746zp4udQh)

## Overview

PopPulse is a read-only monitor for PopSockets' production orders and storefront. Every 5 minutes, it reads PopSockets' production SFCC orders (site AMER) through the SCAPI Orders API and runs 9 checks. A failing check becomes an alert and shows on a local dashboard. It is **read-only**: it never changes an order.

It answers four questions:

| Question | How the monitor answers it |
| --- | --- |
| Are orders still arriving? | Compares storefront orders in the last 30 min with the usual count for that weekday and hour |
| Is every payment method working? | Checks each usual method (Adyen, PayPal, Global-e, TikTok, Apple Pay) has taken orders in the last 2 h |
| Are orders moving through the pipeline? | Finds orders stuck in "ready for export", failed exports, and exported orders not shipped after 7 days |
| Is order data complete? | Checks each recent order for email, items, shipping, payment, transaction ID and integration fields (Adyen, Signifyd, Vertex, Global-e, TikTok) |

**Built with:** Node.js 24 and TypeScript, Playwright Test as the check runner, Docker for scheduling, and a small Node web server for the dashboard.

**Status today:** running locally in Docker on one Mac. Teams alerts are built but switched off during testing.

## How it works

Each run fetches orders from SFCC **once**, saves a redacted copy, and runs every check against that copy. A full run takes about 30 seconds.

```mermaid
flowchart TD
    S["Scheduler (Docker container)<br/>Wakes every 5 minutes, on the clock<br/>Starts one Playwright run"]
    H["Step 1 · SCAPI health test<br/>Gets a read-only OAuth token (sfcc.orders)<br/>Fetches 4 order lists in parallel"]
    API[("SFCC · SCAPI Orders API<br/>Recent orders, last 3 hours<br/>Ready for export, last 7 days<br/>Export failed, last 7 days<br/>Exported, not shipped, last 21 days")]
    R["Step 2 · Redact and save the snapshot<br/>Strips names, emails, addresses, IPs, cards<br/>Writes state/snapshot.json"]
    C["Step 3 · Run the checks<br/>Order flow, payment methods, export status,<br/>shipping time and data completeness<br/>Read the snapshot: no extra API calls"]
    A["Step 4 · Alert reporter<br/>Compares results with open alerts<br/>Sends new, reminder or resolved"]
    T["Teams channel or logs<br/>Adaptive Card when alerts are enabled<br/>Otherwise [alert dry-run] in the logs"]
    HI["Step 5 · Save history<br/>Metrics and run log (kept 20 days)<br/>Heartbeat for the Docker health check"]
    D["Dashboard · localhost:8080<br/>Reads snapshot, metrics, run history<br/>Refreshes every minute"]

    S --> H
    H <--> API
    H --> R --> C --> A --> HI
    A --> T
    HI --> D

    classDef main stroke:#257de0,stroke-width:2px;
    class C main;
```

1. **Scheduler wakes up.** The `order-monitor` container starts a Playwright run every 5 minutes, aligned to the clock (:00, :05, :10…).
2. **Fetch.** The first test gets an OAuth token and asks SCAPI for 4 order lists at the same time. If this step fails, all other checks are skipped and a critical "SCAPI unreachable" alert goes out.
3. **Redact and save.** Personal data is removed and the lists are written to `state/snapshot.json`.
4. **Check.** Each check reads the snapshot, compares it with the limits in `config/thresholds.ts` and the usual counts in `config/baseline.json`, and passes or fails.
5. **Alert.** A custom Playwright reporter turns failures into alerts, without repeating ones already sent.
6. **Save history.** The scheduler computes the dashboard numbers, appends them to the 20-day history, and writes a heartbeat. If no heartbeat appears for 15 minutes, Docker marks the container unhealthy.

## Order lifecycle in SFCC

Discovery on 14 days of orders showed every healthy order passes through the same three states. The monitor watches the gap between each pair.

```mermaid
flowchart LR
    P["1 · Placed<br/>status: new<br/>export: ready<br/>payment: not paid<br/>shipping: not shipped"]
    E["2 · Exported<br/>status: new<br/>export: exported<br/>payment: not paid<br/>shipping: not shipped"]
    SH["3 · Shipped<br/>status: completed<br/>export: exported<br/>payment: paid<br/>shipping: shipped"]

    P -- "export job<br/>5–10 min" --> E
    E -- "warehouse ships<br/>median 9 h · p99 5.2 days" --> SH

    P -.-> C1["Stuck in ready > 60 min<br/>Critical · normal is 5–10 min"]
    P -.-> C2["Export status failed<br/>Critical · should never happen"]
    P -.-> C3["Missing data<br/>Warning · 15 min to 2 h old"]
    E -.-> C4["Not shipped after 7 days<br/>Warning · p99 is 5.2 days"]

    classDef good stroke:#2e9e44,stroke-width:2px;
    classDef crit stroke:#d64545,stroke-width:1.5px;
    classDef warn stroke:#e0a100,stroke-width:1.5px;
    class SH good;
    class C1,C2 crit;
    class C3,C4 warn;
```

Red = **critical** (orders or money at risk now). Amber = **warning** (needs a look today).

Payment status changes to "paid" only when the order ships. So an order that is placed but not paid is normal and is not an alert. SCAPI search never returns orders in the `created` or `failed` states, so failed checkouts are outside what the monitor can see.

## The checks

Each check is a Playwright test. **Critical** means orders or money are at risk now; **warning** means something needs a look today. Limits come from 14 days of real order history (discovery) and live in `config/thresholds.ts`.

| Check | Severity | Fails when | Why this limit |
| --- | --- | --- | --- |
| SCAPI is reachable | Critical | The token or Orders API call fails. All other checks are skipped. | Without data nothing else can be judged |
| Orders have not stopped | Critical | No storefront order for longer than a 1 in 10,000 chance at the usual rate for this hour, and at least 10 min | About 10 min at busy hours, 30+ min at the quietest. Replayed every 5 min over Nov 17–30: no false alarms (1 in 1,000 gave one) |
| Orders are arriving | Critical | 0 storefront orders in 30 min while ≥ 5 are expected | Backstop for the check above |
| Order volume is not abnormally low | Warning | Fewer than 25% of the usual count, when ≥ 12 are expected | Catches a partial outage (one browser, one region) |
| Every usual payment method is taking orders | Critical | A method with ≥ 1% share has 0 orders in 2 h while ≥ 5 are expected | Retired methods (Braintree ApplePay, CREDIT_CARD) are ignored |
| No orders stuck in "ready for export" | Critical | An order sits in ready for more than 60 min | Normal is 5–10 min |
| No orders with export status "failed" | Critical | Any failed export in the last 7 days | Should never happen |
| Exported orders ship on time | Warning | Exported but not shipped after 7 days | p99 time to ship is 5.2 days |
| Recent orders have complete data | Warning | A placed order (15 min to 2 h old) is missing a required field | Fields required depend on the payment method, below |

**Required fields by payment method**

| Payment method | Share of orders | Required fields |
| --- | --- | --- |
| Adyen (cards) and Apple Pay via Adyen | 43.5% | Adyen PSP reference and event code, Signifyd case ID, Vertex tax details |
| PayPal | 21.4% | Vertex tax details |
| Global-e | 20.3% | Global-e order number and cart ID |
| TikTok Shop | 11.3% | TikTok order number, Vertex tax details. No transaction ID needed |

Every placed order also needs an email, at least one item, a shipping address and method, and a payment instrument with a transaction ID when the total is above $0. Orders created by TikTok are left out of the order-flow checks, because they come from the TikTok integration, not the storefront.

## Storefront journeys (browser checks)

Added 2026-12-02. Every 15 minutes a third container opens www.popsockets.com in Chromium and walks the shop like a customer, stopping at the checkout page. It never types an email, address, login or card, and never places an order.

```mermaid
flowchart LR
    H[Home page] --> C["Category page<br/>random, from the header menu"] --> P["Product page<br/>random, must be addable"] --> A[Add to cart] --> M[Mini cart] --> K[Checkout page loads]
    KP["Known product page<br/>fixed product"] --> A2[Add to cart] --> M2[Mini cart] --> K2[Checkout page loads]
```

| Journey | Fails 2 runs in a row → | Why |
| --- | --- | --- |
| Shopper journey (random category and product) | Warning | Often one product or category |
| Known product (fixed product) | Critical | If this fails, the shop itself is likely broken |

Each step records its time, and failures keep a screenshot and a Playwright trace. HTTP 5xx answers from the storefront are counted.

The journeys are part of this project (`tests/storefront`, settings in `config/storefront.ts`), so the container needs nothing else and can run on any host.

**Safety on production**

- Nothing is typed. The last step checks that the checkout page's email field is still empty.
- A network guard (`src/storefront/guard.ts`, unit-tested) blocks any call that would place an order, submit checkout data, log in or subscribe, and fails the journey if one is tried.
- Klaviyo, ad pixels, analytics and the server-side trackers (Converge, `tracker.`/`biofv.popsockets.com`, Einstein activity) are blocked, so monitor visits don't reach marketing data.
- Checked from the traces of real runs: no typing actions; the only writes to the shop are `Cart-AddProduct`, `Product-CanBeAdded` and the ChangeUp donation widget's refresh. Each journey leaves one anonymous basket, which SFCC expires.

**Combined verdict** (top of the dashboard's Storefront panel):

| Browser check | Order checks | Verdict |
| --- | --- | --- |
| Known product fails | Orders dropped | Shop looks down (critical) |
| Passes | Orders dropped | Shop works up to checkout: look at payment and order creation (critical) |
| Known product fails | Normal | One page or the check itself (warning) |
| Passes | Normal | Healthy |

**Waiting for team approval** (phase 2): a dedicated monitor email excluded from Klaviyo, a registered test account, Smarty quota, and an eCDN/WAF allow rule. With those, the journeys can go on to the payment page and check the Adyen form and PayPal button load, still without paying.

## Alerts

Each problem alerts once, repeats while it is still failing, and sends a "resolved" message when it clears. This keeps the channel quiet: one failing check does not post every 5 minutes.

| Situation | What is sent |
| --- | --- |
| A check fails for the first time | **New alert**: check name, severity, order numbers (up to 15) |
| Still failing after `ALERT_REPEAT_MINUTES` (default 60) | **Reminder** with the current order list |
| The check passes again | **Resolved** |
| Still failing, within the repeat time | Nothing |

Open alerts are remembered in `state/alert-state.json`, so a restart does not re-send them.

**Where alerts go**

- `ALERTS_ENABLED=false` (now, testing phase): printed in `docker compose logs` as `[alert dry-run]`.
- `ALERTS_ENABLED=true` and `TEAMS_WEBHOOK_URL` set: posted to a Teams channel as an Adaptive Card through a Teams Workflow webhook. `npm run alert:test` sends a test card.
- The dashboard can also show a desktop notification when the number of open issues goes up.

Alerts carry order numbers only, never customer names, emails or addresses.

## Dashboard

The dashboard at **http://localhost:8080** shows everything the monitor knows on one page. It refreshes every minute, reads only the files the monitor writes, and is reachable only from the same machine.

| Panel | Shows | Data source |
| --- | --- | --- |
| Monitor health | Last run, runs in the last 24 h, and gaps (Mac asleep, Docker stopped) | `reports/runs.jsonl`, `state/heartbeat.json` |
| Open issues | Failing checks and their orders. **Mark as known…** adds a note and greys the issue out | `reports/last-run.json`, `state/findings.json` |
| Checks | Every check: passing, failing or skipped (with the reason) | `reports/last-run.json` |
| Storefront order flow | Orders per 30 min against the usual, for 24 h, 7 days or 20 days | `reports/metrics.jsonl`, `config/baseline.json` |
| Order pipeline | Last storefront order (and how long a gap may last before the "orders have not stopped" alert), waiting for export and stuck, export failed, exported and late, orders with missing data | latest metrics |
| Payment methods | Orders in the last 2 h against the usual, and the last order per method | latest metrics, `state/payment-last-seen.json` |
| Findings tracker | Problems the team is following up, with status (open, investigating, known, fixed) and notes | `state/findings.json` |

**Order lookup:** click any order number, or type one in the lookup box. The dashboard makes one live, read-only SCAPI call and shows the order's statuses, payment, shipments, integration fields and the monitor's verdict. The same view is available in the terminal with `npm run order -- PSA3148434`.

## Code layout and data files

Two Docker containers share one image: **order-monitor** runs the 5-minute loop, **dashboard** serves the web page. They share data through the `state/` and `reports/` folders. `config/` is built into the image.

**Code**

| Path | What it does |
| --- | --- |
| `scripts/scheduler.ts` | The 5-minute loop; the monitor container's main process |
| `src/scapi/client.ts` | OAuth token, Orders API calls, retries on 429/5xx, paging and the 10,000-order split |
| `src/monitor/snapshot.ts` | Fetches the 4 order lists once per run and saves the redacted snapshot |
| `src/checks/rules.ts` | All check logic as pure functions, covered by 18 unit tests |
| `tests/monitor/*.spec.ts` | The checks, written as Playwright tests |
| `src/alerts/` | Playwright reporter, alert state (new / reminder / resolved), Teams sender |
| `src/monitor/metrics.ts` | Numbers saved after every run for the dashboard charts |
| `src/dashboard/` | Dashboard server, findings tracker and web page |
| `src/redact.ts` | Removes personal data before anything is written |
| `config/thresholds.ts` | Every alert limit, with the reasoning from discovery |
| `scripts/discover.ts` | Reads 14 days of orders and builds the baseline and report |
| `scripts/order.ts` | Single-order lookup from the terminal |

**Data files**

| File | Written by | Kept for | Contents |
| --- | --- | --- | --- |
| `state/snapshot.json` | Each run | Latest only | Redacted orders from the 4 lists |
| `state/alert-state.json` | Alert reporter | Until resolved | Open alerts and when each was last sent |
| `state/findings.json` | Dashboard | Permanent | Findings tracker entries and their history |
| `state/heartbeat.json` | Scheduler | Latest only | Time of the last finished run |
| `reports/metrics.jsonl` | Scheduler | 20 days | One line of numbers per run |
| `reports/runs.jsonl` | Scheduler | 20 days | One line per run: passed, failed, duration |
| `reports/last-run.json`, `reports/html/` | Playwright | Latest only | Full result of the last run |
| `state/order-counts.json` | Scheduler (seeded by `npm run baseline:seed`) | 35 days | Storefront and all orders per UTC hour. Counts only |
| `config/baseline.json` | Discovery | Until next discovery | Payment-method shares, and the usual orders per weekday and hour for hours the learned baseline cannot fill yet |

## Running it

**First-time setup**

1. Install Docker Desktop and Node.js 24.
2. Run `npm install` in the project folder.
3. Copy `.env.example` to `.env` and fill in the SCAPI short code, organization ID, tenant ID, site IDs, client ID and client secret. The API client needs only the read-only `sfcc.orders` scope.
4. Run `npm run test:unit` (offline, no API calls) to check the install.
5. Run `docker compose up -d --build` to start the monitor and the dashboard.

**Everyday commands**

| Task | Command |
| --- | --- |
| Start, or rebuild after a code change | `docker compose up -d --build` |
| Watch runs and alerts | `docker compose logs -f` |
| Is it healthy? ("healthy" = a run finished in the last 15 min) | `docker compose ps` |
| Stop | `docker compose down` |
| Open the last run report | `npm run report` |
| Look up an order | `npm run order -- PSA3148434` (add `--json` for the full, redacted order) |
| Run all checks once, by hand | `npm run monitor` |
| Rebuild the discovery baseline and report (about 30 min) | `npm run discover` |
| Seed the learned baseline with the last 28 days (about 10 min) | `npm run baseline:seed` |
| Send a test Teams card | `npm run alert:test` |

**Changing limits:** edit `config/thresholds.ts`. The `config/` folder is built into the image, so rebuild with `docker compose up -d --build` to apply the change.

**Environment settings**

| Setting | Purpose | Default |
| --- | --- | --- |
| `SCAPI_SHORT_CODE`, `SCAPI_ORGANIZATION_ID`, `SCAPI_TENANT_ID` | Which SFCC instance to read | none |
| `SCAPI_SITE_IDS` | Sites to monitor, comma-separated | `AMER` |
| `SCAPI_CLIENT_ID`, `SCAPI_CLIENT_SECRET` | API client (secret, `.env` only) | none |
| `ALERTS_ENABLED` | Send alerts, or only print them | `false` |
| `TEAMS_WEBHOOK_URL` | Teams Workflow webhook (secret) | empty |
| `ALERT_REPEAT_MINUTES` | Reminder interval for an open alert | `60` |
| `MONITOR_INTERVAL_MINUTES` | Time between runs | `5` |

## Security and data handling

The monitor can read orders but cannot change them, and it never stores customer personal data.

| Rule | How it is enforced |
| --- | --- |
| Read-only access | The API client has only the `sfcc.orders` scope. The code refuses to start if `sfcc.orders.rw` is configured. |
| Secrets stay local | Client secret and webhook URL live only in `.env` (file mode 600). `.env` is excluded from Docker images and from version control. Tokens are never logged or saved. |
| No personal data on disk | Before any order is written, `src/redact.ts` removes fields whose names look personal: names, emails, phones, addresses, IPs, card details, payer and session data. Long text is replaced by its length. |
| No personal data in alerts | Alerts and the dashboard show order numbers, statuses and field names, never customer values. |
| Dashboard not exposed | Bound to `127.0.0.1:8080`: only this machine can open it. Changes to findings must come from the same page (same-origin check). |
| Container runs unprivileged | The Docker image runs as the `node` user, not root. |

**Open item:** rotate the SCAPI client secret, since it was shared during setup.

## Known limits

| Limit | Effect | Workaround |
| --- | --- | --- |
| Runs on a laptop | Nothing is checked while the Mac sleeps or is offline (a 17 h gap has been seen) | Move the same Docker image to an always-on host |
| SCAPI search returns only placed orders | Payment declines and abandoned checkouts are invisible | Would need another data source |
| One search returns at most 10,000 orders | Large date ranges must be fetched in parts | Client splits the range by day automatically |
| SCAPI does not say when an order entered a status | "Stuck" is measured from order creation | Roadmap item 2 |
| No job-history endpoint | Export-job health is seen only through stuck orders | Roadmap item 3 |
| Learned baseline needs 2 weeks per weekday-hour | Until mid-December, Fri–Sun hours use the discovery baseline, which includes Black Friday | Fills in on its own; sale days are excluded in `learnedBaseline.excludeDays` |

## Roadmap

| # | Improvement | Value | Status |
| --- | --- | --- | --- |
| 1 | Version control: git and a private repository | Code exists only on one Mac today | Done (GitHub, Dec 3) |
| 2 | Real time-in-status, from the 5-minute snapshots | Exact "in ready for 3 h 10 min" alerts | Next |
| 3 | Export backlog trend and a "backlog growing for 30 min" alert | Catches a slow export job before orders cross 60 min | Next |
| 4 | New anomaly checks: Signifyd REJECT/HOLD spike, $0 tax on US orders, $0-order spike, unexpected Adyen event codes | Catches silent integration failures | Planned |
| 5 | Self-updating baseline: median of the last 4 weeks per weekday-hour | No manual discovery runs | Done (Dec 4) |
| 6 | Per-check repeat intervals, expiring "known" marks | Fewer, better-timed alerts | Planned |
| 7 | Dashboard: finding history, CSV export, "what changed since yesterday" | Easier follow-up | Planned |
| 8 | Automatic unit tests on every change | Catches regressions | Planned |
| 9 | Teams alerts and a daily "monitor is alive" message | Team gets alerts without opening the dashboard | Parked until testing ends |
| 10 | Always-on host (Vercel Pro on a company account, Azure Container Apps or a VM) | 24/7 coverage | Needs a decision from IT |
