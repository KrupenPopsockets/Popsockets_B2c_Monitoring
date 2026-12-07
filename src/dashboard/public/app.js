// PopPulse dashboard. Vanilla JS; Chart.js for the one chart.
'use strict';

const REFRESH_MS = 60_000;
const ORDER_RE = /\b([A-Z]{2,5}\d{5,})\b/g;
const $ = (id) => document.getElementById(id);

let data = null;
let range = '24h';
let chart = null;
let knownCritical = null; // keys of critical issues seen, for desktop notifications

// ---------- helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const linkOrders = (text) => esc(text).replace(ORDER_RE, '<button type="button" class="order" data-order="$1">$1</button>');
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–');
function ago(iso) {
  if (!iso) return 'never';
  const min = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (min < 1) return 'just now';
  if (min < 120) return `${min} min ago`;
  if (min < 2880) return `${(min / 60).toFixed(1)} h ago`;
  return `${(min / 1440).toFixed(1)} days ago`;
}
function duration(min) {
  if (min < 120) return `${min} min`;
  if (min < 2880) return `${Math.floor(min / 60)} h ${min % 60} min`;
  return `${(min / 1440).toFixed(1)} days`;
}
const badge = (cls, label) => `<span class="status s-${cls}">${esc(label)}</span>`;
const tile = (label, value, sub = '', cls = '') =>
  `<div class="tile"><div class="label">${esc(label)}</div><div class="value ${cls ? `s-${cls}` : ''}">${value}</div>${sub ? `<div class="sub">${sub}</div>` : ''}</div>`;

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers ?? {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

// ---------- rendering ----------
function isMuted(issue) {
  return issue.finding && (issue.finding.status === 'known' || issue.finding.status === 'investigating');
}

function monitorStale() {
  const h = data.health;
  return !h.lastRunAt || Date.now() - Date.parse(h.lastRunAt) > 3 * h.intervalMin * 60_000;
}

function renderOverall() {
  const active = data.openIssues.filter((i) => !isMuted(i));
  const critical = active.filter((i) => i.severity === 'critical').length;
  const el = $('overall');
  let cls, label;
  if (monitorStale()) [cls, label] = ['critical', `Monitor not running (last run ${ago(data.health.lastRunAt)})`];
  else if (critical) [cls, label] = ['critical', `${critical} critical issue${critical > 1 ? 's' : ''}`];
  else if (active.length) [cls, label] = ['warning', `${active.length} warning${active.length > 1 ? 's' : ''}`];
  else [cls, label] = ['good', data.openIssues.length ? 'Only known issues open' : 'All checks passing'];
  el.className = `pill status s-${cls}`;
  el.textContent = label;
  document.title = `${active.length ? `(${active.length}) ` : ''}PopPulse`;
  $('sites').textContent = data.sites.join(', ');
  $('updated').textContent = `Page updated ${new Date().toLocaleTimeString()}`;
}

function renderHealth() {
  const h = data.health;
  const stale = monitorStale();
  const runsCls = h.runs24h >= h.expected24h * 0.95 ? 'good' : h.runs24h >= h.expected24h * 0.5 ? 'warning' : 'critical';
  $('health').innerHTML = [
    tile('Last run', esc(ago(h.lastRunAt)), h.lastRunAt ? `${fmtTime(h.lastRunAt)} · ${h.lastRunOk ? badge('good', 'completed') : badge('critical', 'broken')}` : '', stale ? 'critical' : ''),
    tile('Runs in last 24 h', `${h.runs24h}<span class="muted small"> / ${h.expected24h}</span>`, h.broken24h ? badge('critical', `${h.broken24h} broken`) : badge(runsCls, runsCls === 'good' ? 'no gaps' : 'runs missing'), runsCls === 'good' ? '' : runsCls),
    tile('SCAPI fetch', data.lastRun.snapshotSeconds != null ? `${data.lastRun.snapshotSeconds} s` : '–', data.lastRun.snapshotAt ? `data as of ${fmtTime(data.lastRun.snapshotAt)}` : 'no data yet'),
    tile(
      'Baseline',
      !data.baseline ? 'none' : data.baseline.learned ? `last ${data.baseline.learned.weeks} weeks` : esc(fmtTime(data.baseline.generatedAt)),
      !data.baseline
        ? 'run npm run discover'
        : data.baseline.learned
          ? `${data.baseline.learned.hours} of 168 weekday-hours learned; discovery ${esc(fmtTime(data.baseline.generatedAt))} fills the rest`
          : `${data.baseline.days} days of orders`,
    ),
  ].join('');
  const gaps = h.gaps;
  $('gaps').innerHTML = gaps.length
    ? `<div class="small"><strong>Gaps (no runs for more than ${2 * h.intervalMin} min):</strong><ul>${gaps
        .slice(0, 5)
        .map((g) => `<li>${g.to ? '' : badge('critical', 'ongoing') + ' '}${duration(g.minutes)}: ${fmtTime(g.from)} → ${g.to ? fmtTime(g.to) : 'now'}</li>`)
        .join('')}</ul><span class="muted">While the Mac sleeps or Docker is stopped, nothing is checked.</span></div>`
    : '';
}

function renderIssues() {
  const issues = [...data.openIssues].sort((a, b) => isMuted(a) - isMuted(b) || (a.severity === 'critical' ? -1 : 1));
  $('issue-count').textContent = issues.length;
  const active = issues.filter((i) => !isMuted(i));
  setTabBadge('overview', active.length, active.some((i) => i.severity === 'critical') ? 'critical' : 'warning');
  $('issues').innerHTML = issues.length
    ? issues
        .map((i) => {
          const muted = isMuted(i);
          const f = i.finding;
          return `<div class="issue ${muted ? 'muted' : i.severity}">
            <div class="issue-head">
              ${badge(i.severity === 'critical' ? 'critical' : 'warning', i.severity === 'critical' ? 'Critical' : 'Warning')}
              <span class="title">${esc(i.title)}</span>
              <span class="muted small">failing since ${fmtTime(i.firstFailedAt)} (${ago(i.firstFailedAt)})</span>
            </div>
            <pre>${linkOrders(i.lastMessage)}</pre>
            ${f ? `<div class="known-note small"><strong>Tracker:</strong> ${esc(f.title)} · ${badge(f.status === 'open' ? 'warning' : 'muted', f.status)}${f.note ? ` · ${esc(f.note)}` : ''}</div>` : ''}
            <div class="actions">${
              f
                ? `<button type="button" class="ghost small" data-goto-finding="${esc(f.id)}">Open in tracker</button>`
                : `<button type="button" class="small" data-mark-known="${esc(i.key)}">Mark as known…</button>`
            }</div>
          </div>`;
        })
        .join('')
    : `<div class="empty">${badge('good', 'No open issues')}</div>`;
}

function renderChecks() {
  const order = { failed: 0, skipped: 2, passed: 1 };
  const checks = [...data.checks].sort((a, b) => order[a.status] - order[b.status]);
  $('checks-at').textContent = data.lastRun.startedAt ? `last run ${ago(data.lastRun.startedAt)}` : '';
  $('checks').innerHTML = checks.length
    ? checks
        .map((c) => {
          const s =
            c.status === 'passed' ? badge('good', 'Passing') : c.status === 'skipped' ? badge('muted', 'Skipped') : badge(c.severity === 'critical' ? 'critical' : 'warning', c.severity === 'critical' ? 'Critical' : 'Warning');
          const msg = c.status === 'failed' ? c.message.split('\n')[0] : c.message;
          return `<div class="check ${c.status} ${c.severity}">${s} <span class="title">${esc(c.title)}</span>${msg ? `<div class="msg small muted">${linkOrders(msg)}</div>` : ''}</div>`;
        })
        .join('')
    : '<div class="empty">No run yet.</div>';
}

function siteMetrics() {
  return data.metrics ? Object.entries(data.metrics.sites) : [];
}

/** Newest storefront order, and how long a silence may last at this hour before "orders have not stopped" fails. */
function lastOrderTile(m) {
  if (m.lastFlowOrderAt === undefined) return '';
  const limit = m.silenceLimitMinutes;
  const silent = m.lastFlowOrderAt ? (Date.parse(data.metrics.at) - Date.parse(m.lastFlowOrderAt)) / 60_000 : Infinity;
  const over = limit != null && silent > limit;
  const sub = limit != null ? `alert after ${limit} min without one` : 'too quiet to judge';
  return tile('Last storefront order', m.lastFlowOrderAt ? esc(ago(m.lastFlowOrderAt)) : 'over 3 h ago', over ? badge('critical', sub) : esc(sub), over ? 'critical' : '');
}

function renderPipeline() {
  const parts = siteMetrics().map(([site, m]) => {
    const head = data.sites.length > 1 ? `<h3 class="small">${esc(site)}</h3>` : '';
    return (
      head +
      `<div class="tiles">${[
        lastOrderTile(m),
        tile('Orders, last hour', m.ordersLastHour, 'all channels'),
        tile('Waiting for export', m.readyForExport, m.readyStuck ? badge('critical', `${m.readyStuck} over ${data.limits.readyMaxMinutes} min`) : badge('good', 'none stuck'), m.readyStuck ? 'critical' : ''),
        tile('Export failed', m.exportFailed, 'last 7 days', m.exportFailed ? 'critical' : ''),
        tile('Exported, not shipped', m.exportedNotShipped, m.lateShipments ? badge('warning', `${m.lateShipments} over ${data.limits.shipMaxDays} days`) : badge('good', 'none late')),
        tile('Orders with missing data', m.dataProblemOrders, `of ${m.placedChecked} checked (last 2 h)`, m.dataProblemOrders ? 'warning' : ''),
      ].join('')}</div>`
    );
  });
  $('pipeline').outerHTML = `<div id="pipeline">${parts.join('') || '<div class="empty">No data yet.</div>'}</div>`;
}

function paymentStatus(m) {
  if (m.ignored) return badge('muted', 'Retired (ignored)');
  const silentH = m.lastSeen ? (Date.now() - Date.parse(m.lastSeen)) / 3_600_000 : null;
  if (m.last2h === 0 && (m.expected2h ?? 0) >= 5) return badge('critical', 'No orders');
  if (silentH !== null && silentH > 24) return badge('critical', `Silent ${(silentH / 24).toFixed(1)} days`);
  if (m.last2h === 0) return badge('muted', 'Quiet');
  return badge('good', 'Taking orders');
}

function renderPayments() {
  const rows = siteMetrics().flatMap(([site, m]) =>
    Object.entries(m.methods)
      .sort((a, b) => (b[1].baselineShare ?? 0) - (a[1].baselineShare ?? 0))
      .map(([id, x]) => `<tr>
        ${data.sites.length > 1 ? `<td>${esc(site)}</td>` : ''}
        <td><strong>${esc(id)}</strong></td>
        <td class="num">${x.last2h}</td>
        <td class="num">${x.expected2h ?? '–'}</td>
        <td class="num">${x.baselineShare != null ? (x.baselineShare * 100).toFixed(1) + '%' : '–'}</td>
        <td>${x.lastSeen ? `${fmtTime(x.lastSeen)} <span class="muted small">(${ago(x.lastSeen)})</span>` : '–'}</td>
        <td>${paymentStatus(x)}</td>
      </tr>`),
  );
  $('payments').innerHTML = rows.length
    ? `<thead><tr>${data.sites.length > 1 ? '<th>Site</th>' : ''}<th>Method</th><th class="num">Orders, last ${data.limits.paymentWindowMinutes / 60} h</th><th class="num">Usual</th><th class="num">Usual share</th><th>Last order</th><th>Status</th></tr></thead><tbody>${rows.join('')}</tbody>`
    : '<tbody><tr><td class="empty">No data yet.</td></tr></tbody>';
}

const STATUSES = ['open', 'investigating', 'known', 'fixed'];
function renderFindings() {
  const showFixed = $('show-fixed').checked;
  const list = data.findings.filter((f) => showFixed || f.status !== 'fixed');
  $('findings').innerHTML = `<thead><tr><th>Finding</th><th>Orders</th><th>Status</th><th>Note</th><th>Updated</th></tr></thead><tbody>${
    list
      .map(
        (f) => `<tr id="finding-${esc(f.id)}">
          <td><strong>${esc(f.title)}</strong>${f.detail ? `<div class="small muted">${linkOrders(f.detail)}</div>` : ''}${f.checkKey ? '<div class="small muted">linked to a check</div>' : ''}</td>
          <td class="small">${f.orders.map((o) => `<button type="button" class="order" data-order="${esc(o)}">${esc(o)}</button>`).join('<br>') || '–'}</td>
          <td><select data-finding-status="${esc(f.id)}">${STATUSES.map((s) => `<option ${s === f.status ? 'selected' : ''}>${s}</option>`).join('')}</select></td>
          <td><textarea rows="2" data-finding-note="${esc(f.id)}" placeholder="Add a note…">${esc(f.note)}</textarea><button type="button" class="small" data-save-note="${esc(f.id)}">Save note</button></td>
          <td class="small muted">${fmtTime(f.updatedAt)}</td>
        </tr>`,
      )
      .join('') || '<tr><td colspan="5" class="empty">No findings.</td></tr>'
  }</tbody>`;
}

// ---------- chart ----------
async function renderFlow() {
  const hist = await api(`/api/history?range=${range}`);
  const site = data.sites[0];
  const points = hist.sites[site] ?? [];
  const css = getComputedStyle(document.documentElement);
  const color = (v) => css.getPropertyValue(v).trim();
  const labels = points.map((p) => (range === '24h' ? new Date(p.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : fmtTime(p.at)));
  $('flow-caption').textContent = `${site}: storefront orders in the last ${data.limits.flowWindowMinutes} min at each run, vs the usual for that weekday and hour.${range !== '24h' ? ' Hourly averages.' : ''}`;
  $('flow-table').innerHTML = `<table><thead><tr><th>Time</th><th class="num">Orders</th><th class="num">Usual</th></tr></thead><tbody>${points
    .slice(-48)
    .reverse()
    .map((p) => `<tr><td>${fmtTime(p.at)}</td><td class="num">${p.actual}</td><td class="num">${p.expected ?? '–'}</td></tr>`)
    .join('')}</tbody></table>`;
  if (!window.Chart) return;
  // Markers while the history is short; a single point without one is invisible.
  const radius = points.length < 40 ? 3 : 0;
  const cfg = {
    type: 'line',
    data: {
      labels,
      datasets: [
        { label: 'Orders', data: points.map((p) => p.actual), borderColor: color('--series-1'), backgroundColor: color('--series-1'), borderWidth: 2, pointRadius: radius, pointHoverRadius: 5, tension: 0.25 },
        { label: 'Usual', data: points.map((p) => p.expected), borderColor: color('--series-usual'), backgroundColor: color('--series-usual'), borderWidth: 2, borderDash: [5, 4], pointRadius: radius, pointHoverRadius: 5, tension: 0.25 },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: 'index', intersect: false },
      plugins: { legend: { position: 'top', align: 'end', labels: { color: color('--text-2'), boxWidth: 14, boxHeight: 2 } }, tooltip: { enabled: true } },
      scales: {
        x: { ticks: { color: color('--text-2'), maxTicksLimit: 8, autoSkip: true }, grid: { display: false } },
        y: { beginAtZero: true, ticks: { color: color('--text-2'), precision: 0 }, grid: { color: color('--border') } },
      },
    },
  };
  if (chart) {
    chart.data = cfg.data;
    chart.options = cfg.options;
    chart.update();
  } else {
    chart = new Chart($('flow-chart'), cfg);
  }
}

// ---------- storefront ----------
const SF_STATUS = { passed: ['good', 'Passing'], flaky: ['warning', 'Passed on retry'], failed: ['critical', 'Failing'], skipped: ['muted', 'Skipped'] };
const sfBadge = (status) => badge(...(SF_STATUS[status] ?? ['muted', status]));
const sfFiles = (dir) =>
  dir
    ? `<a href="/storefront-files/${encodeURIComponent(dir)}/screenshot.png" target="_blank" rel="noopener">screenshot</a> · <a href="/storefront-files/${encodeURIComponent(dir)}/trace.zip">trace</a>`
    : '';

/** "806611 /en-us/p/accessories/black-%E2%80%94-magsafe-car-vent-mount/806611.html" → "806611 · black — magsafe car vent mount" */
function shortProduct(product) {
  if (!product) return '';
  const [pid, url = ''] = product.split(' ');
  const slug = url.split('/').at(-2) ?? '';
  let name = slug;
  try {
    name = decodeURIComponent(slug);
  } catch {}
  return `${pid} · ${name.replace(/-+/g, ' ').trim()}`;
}

function renderStorefront() {
  const sf = data.storefront;
  const v = data.verdict;
  $('verdict').className = `verdict ${v.level}`;
  $('verdict').textContent = v.text;
  $('sf-at').textContent = sf.lastRunAt ? `last run ${ago(sf.lastRunAt)}` : 'no run yet';

  const expected = Math.round((24 * 60) / sf.intervalMin);
  const runner = tile(
    'Browser check',
    esc(sf.stale ? 'Not running' : ago(sf.lastRunAt)),
    sf.lastRunOk === false ? badge('critical', `broken: ${sf.lastRunProblem}`) : `${sf.runs24h} / ${expected} runs in 24 h · every ${sf.intervalMin} min`,
    sf.stale || sf.lastRunOk === false ? 'critical' : '',
  );
  const tiles = sf.journeys.map((j) => {
    const l = j.latest;
    const cls = l.status === 'failed' ? 'critical' : l.status === 'flaky' ? 'warning' : '';
    const streak = j.consecutiveFails > 1 ? ` · ${j.consecutiveFails} in a row` : '';
    const day = `24 h: ${j.day.runs} runs${j.day.failed ? `, ${j.day.failed} failed` : ''}${j.day.flaky ? `, ${j.day.flaky} on retry` : ''}`;
    return tile(j.name, l.status === 'failed' ? esc(l.failedStep ?? 'Failed') : `${l.seconds} s`, `${sfBadge(l.status)}${streak}<br>${esc(day)}`, cls);
  });
  $('sf-tiles').innerHTML = [runner, ...tiles].join('');

  const recent = sf.journeys
    .flatMap((j) => j.recent)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, 16);
  $('sf-runs').innerHTML = recent.length
    ? `<thead><tr><th>Time</th><th>Journey</th><th>Result</th><th class="num">Seconds</th><th>Detail</th><th class="num">5xx</th><th>Files</th></tr></thead><tbody>${recent
        .map((r) => {
          const what = r.status === 'failed' ? `<strong>${esc(r.failedStep ?? '')}</strong>: ${esc(r.error ?? '')}` : r.status === 'flaky' ? (r.flakyError ? `first try failed: ${esc(r.flakyError)}` : 'first try failed, retry passed') : '';
          const where = [r.category?.split(' (')[0], shortProduct(r.product)].filter(Boolean).map(esc).join('<br>');
          return `<tr><td>${fmtTime(r.at)}</td><td>${esc(r.name)}</td><td>${sfBadge(r.status)}</td><td class="num">${r.seconds}</td><td class="small">${what}${what && where ? '<br>' : ''}<span class="muted">${where}</span></td><td class="num">${r.serverErrors || ''}</td><td class="small">${sfFiles(r.failureDir)}</td></tr>`;
        })
        .join('')}</tbody>`
    : '<tbody><tr><td class="empty">No storefront runs yet.</td></tr></tbody>';
}

let sfRange = '24h';
let sfChart = null;
async function renderStorefrontHistory() {
  const hist = await api(`/api/storefront/history?range=${sfRange}`);
  const sf = data.storefront;

  // Steps: latest seconds per journey vs the usual (median of passing runs in the range).
  const order = [];
  for (const j of sf.journeys) for (const s of j.latest.steps) if (!order.includes(s.title)) order.push(s.title);
  const cell = (j, title) => {
    const s = j.latest.steps.find((x) => x.title === title);
    const usual = hist.stepMedians[j.key]?.find((x) => x.title === title)?.median;
    if (!s) return '<td class="num muted">–</td>';
    // Steps adding up to more than the journey = the clock jumped mid-run (Mac slept): times are wrong.
    const reliable = j.latest.steps.reduce((sum, x) => sum + x.seconds, 0) <= j.latest.seconds + 2;
    if (s.ok && !reliable) return `<td class="num"><span class="muted" title="The clock jumped during this run (the Mac slept?), so step times are not reliable">?</span><span class="muted small"> · ${usual ?? '–'}</span></td>`;
    const cls = !s.ok ? 'step-bad' : usual && s.seconds > 2 * usual && s.seconds - usual > 2 ? 'step-slow' : '';
    return `<td class="num"><span class="${cls}">${s.ok ? s.seconds : 'failed'}</span><span class="muted small"> · ${usual ?? '–'}</span></td>`;
  };
  $('sf-steps').innerHTML = order.length
    ? `<thead><tr><th>Step</th>${sf.journeys.map((j) => `<th class="num">${esc(j.name)}</th>`).join('')}</tr></thead><tbody>${order
        .map((t) => `<tr><td>${esc(t)}</td>${sf.journeys.map((j) => cell(j, t)).join('')}</tr>`)
        .join('')}</tbody>`
    : '<tbody><tr><td class="empty">No run yet.</td></tr></tbody>';

  // Chart: seconds per journey; failed runs as red markers on the time axis.
  const keys = Object.keys(hist.series);
  const ats = [...new Set(keys.flatMap((k) => hist.series[k].points.map((p) => p.at)))].sort();
  const css = getComputedStyle(document.documentElement);
  const color = (v) => css.getPropertyValue(v).trim();
  const colors = [color('--series-1'), color('--series-2'), color('--series-usual')];
  const radius = ats.length < 40 ? 3 : 0;
  const datasets = keys.map((k, i) => {
    const byAt = new Map(hist.series[k].points.map((p) => [p.at, p.seconds]));
    return { label: hist.series[k].name, data: ats.map((at) => byAt.get(at) ?? null), borderColor: colors[i % 3], backgroundColor: colors[i % 3], borderWidth: 2, pointRadius: radius, pointHoverRadius: 5, tension: 0.25, spanGaps: true };
  });
  const failedAt = new Map();
  for (const k of keys) for (const p of hist.series[k].points) if (p.failed) failedAt.set(p.at, (failedAt.get(p.at) ?? 0) + p.failed);
  if (failedAt.size) {
    datasets.push({ type: 'scatter', label: 'Failed runs', data: ats.map((at) => (failedAt.has(at) ? 0 : null)), borderColor: color('--critical'), backgroundColor: color('--critical'), pointStyle: 'triangle', pointRadius: 6 });
  }
  $('sf-chart-note').textContent = sfRange !== '24h' ? '(hourly averages of passing runs)' : '(passing runs)';
  if (!window.Chart) return;
  const cfg = {
    type: 'line',
    data: { labels: ats.map((at) => (sfRange === '24h' ? new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : fmtTime(at))), datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: 'index', intersect: false },
      plugins: { legend: { position: 'top', align: 'end', labels: { color: color('--text-2'), boxWidth: 14, boxHeight: 2 } } },
      scales: {
        x: { ticks: { color: color('--text-2'), maxTicksLimit: 8, autoSkip: true }, grid: { display: false } },
        y: { beginAtZero: true, ticks: { color: color('--text-2') }, grid: { color: color('--border') } },
      },
    },
  };
  if (sfChart) {
    sfChart.data = cfg.data;
    sfChart.options = cfg.options;
    sfChart.update();
  } else {
    sfChart = new Chart($('sf-chart'), cfg);
  }
}

// ---------- order lookup ----------
async function showOrder(orderNo) {
  const dlg = $('order-dialog');
  $('order-title').textContent = orderNo;
  $('order-body').innerHTML = '<p class="muted">Loading from SCAPI…</p>';
  if (!dlg.open) dlg.showModal();
  try {
    const s = await api(`/api/order/${encodeURIComponent(orderNo)}`);
    const kv = (rows) => `<dl class="kv">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl>`;
    $('order-body').innerHTML = `
      <div>${s.problems.length ? s.problems.map((p) => `<div>${badge('critical', p)}</div>`).join('') : badge('good', "No problems by the monitor's rules")}</div>
      ${kv([
        ['Created', `${esc(fmtTime(s.creationDate))} (${esc(s.age)} ago)`],
        ['Created by', esc(`${s.createdBy ?? '–'}${s.channelType ? ` (${s.channelType})` : ''}`)],
        ['Last modified', esc(fmtTime(s.lastModified))],
        ...s.statuses.map(([k, v]) => [`${k} status`, esc(v)]),
        ['Order total', esc(`${s.orderTotal ?? '–'} ${s.currency ?? ''}`)],
        ['Tax total', esc(s.taxTotal ?? '–')],
      ])}
      <h3 class="small">Payment</h3>
      ${kv(s.payments.length ? s.payments.map((p) => [`${p.method}${p.cardType ? ` ${p.cardType}` : ''}`, `${esc(p.amount ?? '–')} · ${p.hasTransactionId ? 'transaction ID present' : badge('critical', 'no transaction ID')}`]) : [['(none)', 'no payment instrument']])}
      <h3 class="small">Shipping</h3>
      ${kv(s.shipments.map((x) => [`Shipment ${x.id}`, esc(`${x.method ?? 'no method'} · ${x.country ?? '?'} · tracking ${x.hasTracking ? 'present' : 'none yet'}`)]))}
      <h3 class="small">Integrations</h3>
      ${kv(s.integrations.map((i) => [i.label, i.missing ? (i.required ? badge('critical', 'missing (required)') : '<span class="muted">not set (not required for this payment method)</span>') : esc(i.value)]))}
      <p class="small muted">Full history (export attempts, Adyen and Signifyd notes): Business Manager → Merchant Tools → Ordering → Orders → ${esc(s.orderNo)} → Notes.</p>`;
  } catch (err) {
    $('order-body').innerHTML = `<p>${badge('critical', err.message)}</p>`;
  }
}

// ---------- notifications ----------
function notifyNewCritical() {
  const crit = data.openIssues.filter((i) => i.severity === 'critical' && !isMuted(i));
  const keys = new Set(crit.map((i) => i.key));
  if (knownCritical && 'Notification' in window && Notification.permission === 'granted') {
    for (const i of crit) if (!knownCritical.has(i.key)) new Notification('PopPulse: critical issue', { body: i.title });
  }
  knownCritical = keys;
  $('notify-btn').hidden = !('Notification' in window) || Notification.permission !== 'default';
}

// ---------- $0 orders ----------
const ZERO_PAGE_SIZE = 25;
let zeroData = null;
let zeroPage = 0;
let zeroSource = 'storefront'; // 'storefront' | 'tiktok'
const localDay = (iso) => new Date(iso).toLocaleDateString('en-CA'); // YYYY-MM-DD, local time
const money = (n, cur) => (cur === 'USD' || !cur ? `$${n.toFixed(2)}` : `${n.toFixed(2)} ${esc(cur)}`);

async function renderZeroOrders() {
  const source = zeroSource;
  const z = await api(`/api/zero-orders?source=${source}`);
  if (source !== zeroSource) return; // switched while loading
  zeroData = z;
  $('zero-count').textContent = z.orders.length;
  // TikTok orders are always $0 in SFCC, so only storefront ones count on the tab badge.
  setTabBadge('zero', z.counts.storefront);
  $('zero-n-storefront').textContent = z.counts.storefront;
  $('zero-n-tiktok').textContent = z.counts.tiktok;
  const tiktok = source === 'tiktok';
  $('zero-title').textContent = tiktok ? 'TikTok orders' : '$0 orders';
  $('zero-desc').textContent = tiktok
    ? 'Orders imported from TikTok (TikTok takes the payment, so they are $0 in SFCC)'
    : 'Storefront orders with a total of $0 or less';
  $('zero-cancelled').textContent = z.cancelledHidden ? ` (${z.cancelledHidden})` : '';

  // One tile per day, today first.
  const days = [];
  for (let i = 0; i < z.days; i++) days.push(localDay(Date.now() - i * 86_400_000));
  const byDay = new Map(days.map((d) => [d, []]));
  for (const o of z.orders) byDay.get(localDay(o.createdAt))?.push(o);
  $('zero-days').innerHTML = [...byDay]
    .map(([day, list], i) => {
      const label = i === 0 ? 'Today' : i === 1 ? 'Yesterday' : new Date(`${day}T12:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
      const noPayment = list.filter((o) => !o.paymentMethods.length).length;
      return tile(label, list.length, list.length ? `${noPayment} with no payment method` : '<span class="muted">none</span>');
    })
    .join('');

  renderZeroPage();
  // Emails are looked up in batches; fetch the next batch right away instead of waiting a minute.
  clearTimeout(zeroTimer);
  if (z.orders.some((o) => !o.emailLoaded) && !z.lookupError) zeroTimer = setTimeout(renderZeroOrders, 1000);
}
let zeroTimer;

/** The current page of the table (no new request: paging only re-draws). */
function renderZeroPage() {
  const z = zeroData;
  if (!z) return;
  const pages = Math.max(1, Math.ceil(z.orders.length / ZERO_PAGE_SIZE));
  zeroPage = Math.min(Math.max(zeroPage, 0), pages - 1);
  const from = zeroPage * ZERO_PAGE_SIZE;
  const pageOrders = z.orders.slice(from, from + ZERO_PAGE_SIZE);

  const waiting = z.orders.filter((o) => !o.emailLoaded).length;
  const note = z.lookupError
    ? `<p class="small s-warning">Some emails could not be looked up: ${esc(z.lookupError)}</p>`
    : waiting
      ? `<p class="muted small">Looking up ${waiting} emails…</p>`
      : '';
  const rows = pageOrders.map((o) => `<tr>
      <td class="nowrap">${fmtTime(o.createdAt)}</td>
      <td><button type="button" class="order" data-order="${esc(o.orderNo)}">${esc(o.orderNo)}</button></td>
      <td>${o.emailLoaded ? (o.email ? `<a href="mailto:${esc(o.email)}">${esc(o.email)}</a>` : '<span class="muted">none</span>') : '<span class="muted">looking up…</span>'}</td>
      <td>${o.registered == null ? '' : o.registered ? 'Registered' : 'Guest'}</td>
      <td class="num${o.total < 0 ? ' s-warning' : ''}">${money(o.total, o.currency)}</td>
      <td class="promo small">${esc([...o.coupons, ...o.promotions.filter((p) => !o.coupons.includes(p))].join(", ") || "–")}</td>
      <td>${esc(o.paymentMethods.join(', ') || 'none')}</td>
      <td class="small">${esc([o.status, o.paymentStatus, o.exportStatus].filter(Boolean).join(' · '))}</td>
      <td class="small">${esc(o.createdBy ?? '')}</td>
    </tr>`);
  $('zero-orders').innerHTML = rows.length
    ? `<thead><tr><th>Created</th><th>Order</th><th>Email</th><th>Customer</th><th class="num">Total</th><th>Coupon / promotion</th><th>Payment</th><th>Status · payment · export</th><th>Created by</th></tr></thead><tbody>${rows.join('')}</tbody>`
    : `<tbody><tr><td class="empty">No ${zeroSource === 'tiktok' ? 'TikTok' : '$0'} orders in the last 5 days.</td></tr></tbody>`;
  document.getElementById('zero-note')?.remove();
  if (note) $('zero-orders').closest('.table-wrap').insertAdjacentHTML('beforebegin', `<div id="zero-note">${note}</div>`);

  $('zero-pager').innerHTML = z.orders.length > ZERO_PAGE_SIZE
    ? `<button type="button" class="ghost small" data-zero-page="${zeroPage - 1}" ${zeroPage === 0 ? 'disabled' : ''}>‹ Previous</button>
       <span>Page ${zeroPage + 1} of ${pages} <span class="muted">· orders ${from + 1}–${from + pageOrders.length} of ${z.orders.length}</span></span>
       <button type="button" class="ghost small" data-zero-page="${zeroPage + 1}" ${zeroPage >= pages - 1 ? 'disabled' : ''}>Next ›</button>`
    : '';
}

// ---------- theme ----------
const THEME_KEY = 'poppulse-theme';
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
const currentTheme = () => document.documentElement.dataset.theme || (systemDark.matches ? 'dark' : 'light');

function updateThemeButton() {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  const btn = $('theme-btn');
  btn.querySelector('span').textContent = next === 'dark' ? '🌙' : '☀️';
  btn.setAttribute('aria-label', `Switch to ${next} mode`);
  btn.title = `Switch to ${next} mode`;
}

// Charts read their colours from CSS variables when drawn, so redraw them after a theme change.
function onThemeChange() {
  updateThemeButton();
  if (data) Promise.all([renderFlow(), renderStorefrontHistory()]).catch(() => {});
}

function toggleTheme() {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem(THEME_KEY, next); } catch {}
  onThemeChange();
}

// With no saved choice, follow the operating system's setting as it changes.
systemDark.addEventListener('change', () => {
  if (!document.documentElement.dataset.theme) onThemeChange();
});
updateThemeButton();

// ---------- tabs ----------
const TABS = ['overview', 'storefront', 'orders', 'zero', 'findings'];
let activeTab = 'overview';

function showTab(name, { focus = false, updateHash = true } = {}) {
  if (!TABS.includes(name)) name = 'overview';
  activeTab = name;
  for (const t of TABS) {
    const on = t === name;
    const btn = $(`tabbtn-${t}`);
    btn.setAttribute('aria-selected', String(on));
    btn.tabIndex = on ? 0 : -1;
    $(`tab-${t}`).hidden = !on;
  }
  if (focus) $(`tabbtn-${name}`).focus();
  // On a phone the tab bar scrolls sideways: keep the chosen tab in view.
  $(`tabbtn-${name}`).scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (updateHash && location.hash !== `#${name}`) history.replaceState(null, '', `#${name}`);
  // A chart drawn while its tab was hidden has no size; fit it now that it is visible.
  if (name === 'orders') chart?.resize();
  if (name === 'storefront') sfChart?.resize();
}

// Counts on the tabs, so problems on a hidden tab are still noticed.
function setTabBadge(tab, n, tone = '') {
  const el = $(`tab-badge-${tab}`);
  el.hidden = !n;
  el.textContent = n;
  el.className = `tab-badge${n && tone ? ` ${tone}` : ''}`;
}

document.querySelector('.tabs').addEventListener('keydown', (e) => {
  const i = TABS.indexOf(activeTab);
  const next = { ArrowRight: TABS[(i + 1) % TABS.length], ArrowLeft: TABS[(i - 1 + TABS.length) % TABS.length], Home: TABS[0], End: TABS.at(-1) }[e.key];
  if (!next) return;
  e.preventDefault();
  showTab(next, { focus: true });
});
window.addEventListener('hashchange', () => showTab(location.hash.slice(1), { updateHash: false }));
showTab(location.hash.slice(1) || 'overview', { updateHash: false });

// ---------- phone tables ----------
// On small screens each row of a "cards" table is shown as a card, with every cell
// labelled by its column header (CSS reads the label from data-label).
function labelCells(table) {
  const heads = [...table.querySelectorAll('thead th')].map((th) => th.textContent.trim());
  if (!heads.length) return;
  for (const tr of table.querySelectorAll('tbody tr')) {
    [...tr.cells].forEach((td, i) => { if (td.colSpan === 1 && heads[i]) td.dataset.label = heads[i]; });
  }
}
for (const table of document.querySelectorAll('table.cards')) {
  new MutationObserver(() => labelCells(table)).observe(table, { childList: true });
}

// ---------- load & events ----------
async function load() {
  try {
    data = await api('/api/overview');
    renderOverall();
    renderHealth();
    renderIssues();
    renderChecks();
    renderStorefront();
    renderPipeline();
    renderPayments();
    if (!document.activeElement?.closest?.('#findings')) renderFindings();
    notifyNewCritical();
    await Promise.all([renderFlow(), renderStorefrontHistory(), renderZeroOrders()]);
  } catch (err) {
    $('overall').className = 'pill status s-critical';
    $('overall').textContent = `Dashboard error: ${err.message}`;
  }
}

document.addEventListener('click', async (e) => {
  const t = e.target.closest('button');
  if (!t) return;
  if (t.dataset.tab) return showTab(t.dataset.tab);
  if (t.dataset.order) return showOrder(t.dataset.order);
  if (t.dataset.sfRange) {
    sfRange = t.dataset.sfRange;
    document.querySelectorAll('[data-sf-range]').forEach((b) => b.classList.toggle('on', b === t));
    return renderStorefrontHistory();
  }
  if (t.dataset.zeroSource) {
    if (t.dataset.zeroSource === zeroSource) return;
    zeroSource = t.dataset.zeroSource;
    zeroPage = 0;
    document.querySelectorAll('[data-zero-source]').forEach((b) => {
      b.classList.toggle('on', b === t);
      b.setAttribute('aria-pressed', String(b === t));
    });
    clearTimeout(zeroTimer);
    return renderZeroOrders();
  }
  if (t.dataset.zeroPage) {
    zeroPage = Number(t.dataset.zeroPage);
    renderZeroPage();
    return $('h-zero').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  if (t.dataset.range) {
    range = t.dataset.range;
    document.querySelectorAll('[data-range]').forEach((b) => b.classList.toggle('on', b === t));
    return renderFlow();
  }
  if (t.dataset.markKnown) {
    const issue = data.openIssues.find((i) => i.key === t.dataset.markKnown);
    const note = prompt(`Mark "${issue.title}" as a known issue.\nNote (e.g. "team investigating, ticket #123"):`);
    if (note === null) return;
    const orders = [...new Set(issue.lastMessage.match(ORDER_RE) ?? [])];
    await api('/api/findings', { method: 'POST', body: JSON.stringify({ title: issue.title, detail: issue.lastMessage.split('\n')[0], status: 'known', note, orders, checkKey: issue.key }) });
    return load();
  }
  if (t.dataset.gotoFinding) {
    $('show-fixed').checked = true;
    showTab('findings');
    renderFindings();
    return $(`finding-${t.dataset.gotoFinding}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  if (t.dataset.saveNote) {
    const id = t.dataset.saveNote;
    const note = document.querySelector(`[data-finding-note="${id}"]`).value;
    await api(`/api/findings/${id}`, { method: 'PATCH', body: JSON.stringify({ note }) });
    t.textContent = 'Saved ✓';
    setTimeout(load, 600);
  }
  if (t.id === 'theme-btn') return toggleTheme();
  if (t.id === 'order-close') $('order-dialog').close();
  if (t.id === 'notify-btn') {
    await Notification.requestPermission();
    notifyNewCritical();
  }
});

document.addEventListener('change', async (e) => {
  const id = e.target.dataset?.findingStatus;
  if (id) {
    await api(`/api/findings/${id}`, { method: 'PATCH', body: JSON.stringify({ status: e.target.value }) });
    load();
  }
  if (e.target.id === 'show-fixed') renderFindings();
});

$('lookup').addEventListener('submit', (e) => {
  e.preventDefault();
  showOrder($('lookup-input').value.trim().toUpperCase());
});

$('finding-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  await api('/api/findings', {
    method: 'POST',
    body: JSON.stringify({ title: fd.get('title'), detail: fd.get('detail'), orders: String(fd.get('orders') ?? '').split(/[\s,]+/).filter(Boolean) }),
  });
  e.target.reset();
  load();
});

$('order-dialog').addEventListener('click', (e) => {
  if (e.target === $('order-dialog')) $('order-dialog').close();
});

load();
setInterval(load, REFRESH_MS);
