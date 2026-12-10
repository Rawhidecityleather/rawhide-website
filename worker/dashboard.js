/**
 * Order dashboard — what came in, what it's worth, and what still has to go out
 * the door.
 *
 * Everything is server-rendered from one pass over the order list: Snipcart's,
 * with Etsy's orders folded in when Etsy is connected (worker/etsy.js hands
 * them over already in Snipcart's shape, marked `source: 'etsy'`). The
 * only client-side JavaScript handles selection, the Pirate Ship export,
 * posting tracking numbers back, and the note to a customer (see
 * worker/customer-mail.js).
 */

import {
  esc, money, moneyShort, tinyDate, shortDate, daysUntil,
  orderShipBy, dueCountdown, monthKey, monthLabel,
} from './lib.js';
import {
  isCancelled, isShipped, needsShipping, netRevenue, grandTotal,
  countsAsSale, refundState,
} from './snipcart.js';
import {
  orderWeightOunces,
  pirateShipAddressBlock,
  PIRATE_SHIP_URL,
  PIRATE_SHIP_SINGLE_URL,
} from './pirateship.js';
import {
  quoteStatus, quoteWarnings, findQuoteOrder, quotePayment, quoteGrandTotal,
  isPaidCashJob, quoteRefunded, quoteRefundState,
} from './quote.js';
import { renderPromoCard, isLive, quoteDiscountRate } from './promo.js';
import { renderRecoveryCard } from './recovery-card.js';
import { renderCouponCard } from './coupon.js';
import { renderTodoCard } from './todo.js';
import { renderAlertsCard } from './alerts-card.js';
import { renderBuildCard } from './build-list.js';
import { SLIP_LIST_KEY } from './slip.js';
import { mailButton, renderMailDialog } from './customer-mail.js';
import {
  isEtsyOrder, etsyOrderLink, etsyBannerText, renderEtsyCard,
} from './etsy.js';

const RANGES = [
  { key: '30d', label: 'Last 30 days', compare: 'vs prior 30 days' },
  { key: 'month', label: 'This month', compare: 'vs last month, same days in' },
  { key: 'year', label: 'This year', compare: 'vs last year, same days in' },
  { key: 'all', label: 'All time', compare: '' },
];

export const DEFAULT_RANGE = '30d';

function rangeInfo(key) {
  return RANGES.find((r) => r.key === key) || RANGES[0];
}

/* ------------------------------------------------------------- analytics */

/**
 * The window to report on, plus the window to compare it against.
 *
 * Calendar ranges compare against the same slice of the previous calendar
 * period, not against the equal-length span immediately before. On the 4th of
 * the month "this month" has to be measured against the first four days of last
 * month — measuring it against the last four days of last month reads as a
 * collapse every time a month turns over.
 */
function rangeBounds(key) {
  const now = new Date();
  const end = now.getTime();

  if (key === 'month') {
    const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
    const prevStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1);
    return { start, end, prevStart, prevEnd: prevStart + (end - start) };
  }
  if (key === 'year') {
    const start = Date.UTC(now.getUTCFullYear(), 0, 1);
    const prevStart = Date.UTC(now.getUTCFullYear() - 1, 0, 1);
    return { start, end, prevStart, prevEnd: prevStart + (end - start) };
  }
  if (key === 'all') {
    return { start: 0, end, prevStart: null, prevEnd: null };
  }
  const span = 30 * 86400000;
  const start = end - span;
  return { start, end, prevStart: start - span, prevEnd: start };
}

function placedAt(order) {
  const d = new Date(order.creationDate);
  return isNaN(d) ? 0 : d.getTime();
}

/**
 * A paid cash job is money the shop took that Snipcart never saw. For the
 * revenue figures it stands in line with the orders as a sale dated the day it
 * was paid; `worth` and `isSale` are the two questions every total asks.
 */
const worth = (sale) => (sale.cashJob
  ? quoteGrandTotal(sale.cashJob) - quoteRefunded(sale.cashJob)
  : netRevenue(sale));
const isSale = (sale) => (sale.cashJob
  ? quoteRefundState(sale.cashJob) !== 'full'
  : countsAsSale(sale));
const refundedOn = (sale) => (sale.cashJob
  ? quoteRefunded(sale.cashJob)
  : Number(sale.refundsAmount) || 0);
const refundOf = (sale) => (sale.cashJob ? quoteRefundState(sale.cashJob) : refundState(sale));

export function analyze(orders, requestedRange, { cashJobs = [] } = {}) {
  // An unknown ?range= falls back rather than rendering a window nothing labels.
  const rangeKey = RANGES.some((r) => r.key === requestedRange) ? requestedRange : DEFAULT_RANGE;
  const sorted = orders.toSorted((a, b) => placedAt(b) - placedAt(a));
  const { start, end, prevStart, prevEnd } = rangeBounds(rangeKey);

  const inRange = sorted.filter((o) => {
    const t = placedAt(o);
    return t >= start && t <= end;
  });

  // Money only. The lists above stay real orders, the website's and Etsy's —
  // the queue and the order table place cash jobs themselves.
  const sales = [
    ...sorted,
    ...cashJobs.map((quote) => ({ cashJob: quote, creationDate: quote.paidAt })),
  ];
  const salesInRange = sales.filter((s) => {
    const t = placedAt(s);
    return t >= start && t <= end;
  });

  const comparable = prevStart !== null;
  const previous = comparable
    ? sales.filter((s) => {
        const t = placedAt(s);
        return t >= prevStart && t < prevEnd;
      })
    : [];

  const revenue = sum(salesInRange, worth);
  const paidCount = salesInRange.filter(isSale).length;

  // The queue is the one list that isn't newest-first: it's work to be done,
  // so it runs most-overdue down to furthest-out. An order with nothing to date
  // it — no items, or a creation date Snipcart mangled — sorts to the bottom
  // rather than pretending to be due today.
  const queue = sorted.filter(needsShipping).sort((a, b) => {
    const da = orderShipBy(a);
    const db = orderShipBy(b);
    if (!da || !db) return (da ? 0 : 1) - (db ? 0 : 1);
    // Same deadline: the one that's been waiting longer goes first.
    return da.getTime() - db.getTime() || placedAt(a) - placedAt(b);
  });
  // Queue is already sorted soonest-first, so the head of the list is the next
  // thing due and anything past its date is bunched at the front.
  const dueDates = queue.map(orderShipBy).filter(Boolean);
  const overdue = dueDates.filter((d) => daysUntil(d) < 0).length;

  return {
    rangeKey,
    orders: sorted,
    inRange,
    queue,
    overdue,
    nextDue: dueDates[0] || null,
    revenue,
    paidCount,
    avgOrder: paidCount ? revenue / paidCount : 0,
    lifetime: sum(sales, worth),
    lifetimeCount: sales.filter(isSale).length,
    prevRevenue: comparable ? sum(previous, worth) : null,
    prevCount: comparable ? previous.filter(isSale).length : null,
    months: monthSeries(sales, 12),
    products: topProducts(salesInRange),
    refunded: sum(salesInRange, refundedOn),
    refundedCount: salesInRange.filter((s) => refundOf(s) !== 'none').length,
  };
}

function sum(list, fn) {
  return list.reduce((total, item) => total + (fn(item) || 0), 0);
}

/** Net revenue per month for the last `count` months, oldest first. */
function monthSeries(orders, count) {
  const now = new Date();
  const buckets = new Map();

  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    buckets.set(
      d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0'),
      { revenue: 0, orders: 0 }
    );
  }

  for (const order of orders) {
    const bucket = buckets.get(monthKey(order.creationDate));
    if (!bucket) continue;
    bucket.revenue += worth(order);
    if (isSale(order)) bucket.orders += 1;
  }

  return [...buckets.entries()].map(([key, value]) => ({ key, ...value }));
}

function topProducts(orders) {
  const totals = new Map();

  for (const order of orders) {
    // A cash job is one line under its own title — the same way a card quote
    // already shows up here, as the single item its order carries.
    if (order.cashJob) {
      if (!isSale(order)) continue;
      const name = order.cashJob.title || 'Custom build';
      const row = totals.get(name) || { name, units: 0, revenue: 0 };
      row.units += 1;
      row.revenue += worth(order);
      totals.set(name, row);
      continue;
    }
    if (!countsAsSale(order)) continue;
    for (const item of order.items || []) {
      const name = item.name || item.id || 'Custom build';
      const row = totals.get(name) || { name, units: 0, revenue: 0 };
      row.units += Number(item.quantity) || 1;
      row.revenue += Number(item.totalPrice ?? item.price ?? 0) || 0;
      totals.set(name, row);
    }
  }

  return [...totals.values()].sort((a, b) => b.revenue - a.revenue).slice(0, 8);
}

/**
 * Paid cash jobs the shop still has to hand over.
 *
 * Same order as the rest of the queue: longest-waiting first. A job refunded
 * in full is off the bench, the same as a refunded order. Exported because the
 * Worker asks the same question before the page is drawn, to know which quote
 * records the build list needs — see loadBuildQuotes in worker/build-list.js.
 */
export function cashJobsWaiting(quotes = []) {
  return quotes.filter(isPaidCashJob)
    .filter((q) => !q.handedOverAt && quoteRefundState(q) !== 'full')
    .sort((a, b) => String(a.paidAt).localeCompare(String(b.paidAt)));
}

/* --------------------------------------------------------------- rendering */

export function renderDashboard(stats, {
  truncated, quotes = [], toCheck = 0, promo = null, promoReady = true, snipcartRule = null,
  recovery = null, coupons = null, couponsReady = true, saleProducts = [],
  todos = null, todosReady = true, todoMailReady = true, alerts = null,
  // Whether the Email button on an order's row can send. Off, the buttons stay
  // but are greyed out — see mailButton in worker/customer-mail.js.
  mailReady = true,
  // Full quote records for the crew jobs on the bench, by id, so the build
  // list can write out their lines. Without them it links to the sheet.
  buildQuotes = new Map(),
  // What getEtsyOrders said: off, not connected, read, or failed. Its orders
  // are already in `stats`; this is only for the card and the warning. Null
  // draws neither, which is what every caller that predates Etsy passes.
  etsy = null,
} = {}) {
  const rangeLabel = rangeInfo(stats.rangeKey).label;

  // A card quote is already in the queue and the order list as its Snipcart
  // order. A cash job never reaches Snipcart, so it gets put there by hand.
  const cashJobs = quotes.filter(isPaidCashJob);
  const cashWaiting = cashJobsWaiting(quotes);
  const { start, end } = rangeBounds(stats.rangeKey);
  const cashInRange = cashJobs.filter((q) => {
    const t = Date.parse(q.paidAt) || 0;
    return t >= start && t <= end;
  });

  return `<div class="shell">
  ${renderRail({
    queueCount: stats.queue.length + cashWaiting.length,
    openQuotes: quotes.filter((q) => quoteStatus(q, stats.orders) === 'open').length,
    toCheck,
    saleLive: isLive(promo),
    leftCarts: recovery ? recovery.carts.length : 0,
    openTodos: todos ? todos.items.filter((i) => !i.done).length : 0,
    etsy: Boolean(etsy),
    active: 'orders',
  })}
  <main class="main">
    ${renderTopbar(stats, rangeLabel)}
    <div class="pad">
      ${truncated ? banner('Showing the most recent 2,000 orders. Lifetime totals above that are not counted.') : ''}
      ${etsyBannerText(etsy) ? banner(etsyBannerText(etsy)) : ''}
      ${renderTodoCard(todos, { ready: todosReady, mailReady: todoMailReady })}
      ${renderKpis(stats, rangeLabel, cashWaiting.length)}
      <div class="split">
        ${renderChart(stats.months)}
        ${renderProducts(stats.products, rangeLabel)}
      </div>
      ${renderBuildCard(stats.queue, cashWaiting, { quotes: buildQuotes })}
      ${renderQueue(stats.queue, cashWaiting, mailReady)}
      ${renderTrackingPanel()}
      ${renderQuotes(quotes, stats.orders, quoteDiscountRate(promo))}
      ${renderPromoCard(promo, { ready: promoReady, rule: snipcartRule, extra: saleProducts })}
      ${recovery ? renderRecoveryCard(recovery) : ''}
      ${renderCouponCard(coupons, { ready: couponsReady })}
      ${renderOrders(stats.inRange, rangeLabel, cashInRange, mailReady)}
      ${renderEtsyCard(etsy, {
        inRange: stats.inRange, all: stats.orders, rangeLabel,
        isSale: countsAsSale, worth: netRevenue, owed: needsShipping,
      })}
      ${alerts ? renderAlertsCard(alerts) : ''}
    </div>
  </main>
</div>
<div class="toast" id="toast" role="status" aria-live="polite"></div>
${renderMailDialog()}`;
}

/**
 * The nav, shared by every page behind the login. Exported because the receipts
 * page draws the same one — two rails that drift apart is how a dashboard grows
 * a page nobody can find their way back from.
 *
 * The order links are in-page anchors on the dashboard itself and full paths
 * from anywhere else, so they work from both.
 */
export function renderRail({
  queueCount = 0, openQuotes = 0, toCheck = 0, saleLive = false, leftCarts = 0, openTodos = 0,
  // The Etsy link only shows on the dashboard itself, where the card is.
  etsy = false,
  active = 'orders',
} = {}) {
  const link = (href, label, badge, key = 'orders') =>
    `<a href="${href}"${key === active ? ' class="on" aria-current="page"' : ''}>${esc(label)}${
      badge ? `<span class="railbadge">${esc(String(badge))}</span>` : ''
    }</a>`;

  const base = active === 'orders' ? '' : '/dashboard';

  return `<aside class="rail">
    <div class="railtop">
      <img src="/assets/img/logo.png" alt="Rawhide City Leather" onerror="this.remove()">
      <p class="railname">Rawhide City<br>Leather</p>
    </div>
    <nav class="railnav">
      ${link(base + '#todo', 'LWFD to-do', openTodos || null)}
      ${link(base + '#overview', 'Overview')}
      ${link(base + '#build', 'Build list')}
      ${link(base + '#queue', 'Ship queue', queueCount || null)}
      ${link(base + '#tracking', 'Add tracking')}
      ${link(base + '#quotes', 'Quotes', openQuotes || null)}
      ${link(base + '#sale', 'Sale banner', saleLive ? 'Live' : null)}
      ${link(base + '#recovery', 'Cart recovery', leftCarts || null)}
      ${link(base + '#coupon', 'One-off coupon')}
      ${link(base + '#orders', 'All orders')}
      ${etsy ? link(base + '#etsy', 'Etsy') : ''}
      ${link(base + '#alerts', 'Alerts & email')}
      ${link('/dashboard/products', 'Products', null, 'products')}
      ${link('/dashboard/expenses', 'Receipts', toCheck || null, 'expenses')}
    </nav>
    <div class="railfoot">
      <a href="${PIRATE_SHIP_URL}" target="_blank" rel="noopener noreferrer">Pirate Ship &nearr;</a>
      <a href="https://app.snipcart.com/dashboard" target="_blank" rel="noopener noreferrer">Snipcart &nearr;</a>
      <a href="/" target="_blank" rel="noopener noreferrer">Storefront &nearr;</a>
    </div>
  </aside>`;
}

function renderTopbar(stats, rangeLabel) {
  const options = RANGES.map((r) =>
    `<a class="chip${r.key === stats.rangeKey ? ' on' : ''}" href="?range=${r.key}">${esc(r.label)}</a>`
  ).join('');

  return `<header class="topbar">
    <div class="topleft">
      <h1>Orders</h1>
      <p class="sub">${esc(rangeLabel)} &middot; synced ${esc(clockTime())}</p>
    </div>
    <div class="topright">
      <div class="chips">${options}</div>
      <button type="button" class="btn ghost" onclick="location.reload()">Refresh</button>
    </div>
  </header>`;
}

function clockTime() {
  return new Date().toLocaleTimeString('en-US', {
    hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York', timeZoneName: 'short',
  });
}

function renderKpis(stats, rangeLabel, cashWaiting = 0) {
  const compare = rangeInfo(stats.rangeKey).compare;
  const revenueDelta = delta(stats.revenue, stats.prevRevenue);
  const countDelta = delta(stats.paidCount, stats.prevCount);

  const tiles = [
    {
      label: 'Net revenue',
      // Refunds are already out of this number; say so rather than leaving him
      // to wonder why it trails what Stripe deposited.
      note: stats.refunded
        ? `after ${money(stats.refunded, 'usd')} refunded`
        : (revenueDelta ? compare : rangeLabel),
      value: moneyShort(stats.revenue),
      exact: money(stats.revenue, 'usd'),
      delta: revenueDelta,
    },
    {
      label: 'Orders',
      note: countDelta ? compare : rangeLabel,
      value: String(stats.paidCount),
      delta: countDelta,
    },
    {
      label: 'Average order',
      note: rangeLabel,
      value: moneyShort(stats.avgOrder),
      exact: money(stats.avgOrder, 'usd'),
    },
    {
      label: 'Awaiting shipment',
      // Amber is for something actually going wrong. A full queue on schedule
      // is just work; a queue with a missed date is the thing to look at.
      note: !stats.queue.length
        ? (cashWaiting ? `cash job${cashWaiting === 1 ? '' : 's'} to hand over` : 'nothing waiting')
        : stats.overdue ? `${stats.overdue} past due`
        : stats.nextDue ? `next due ${tinyDate(stats.nextDue)}`
        : 'no dates on file',
      value: String(stats.queue.length + cashWaiting),
      flag: stats.overdue > 0,
    },
    {
      label: 'Lifetime revenue',
      note: `${stats.lifetimeCount} paid order${stats.lifetimeCount === 1 ? '' : 's'}`,
      value: moneyShort(stats.lifetime),
      exact: money(stats.lifetime, 'usd'),
      wide: true,
    },
  ];

  return `<section id="overview" class="kpis">
    ${tiles.map((t) => `<article class="kpi${t.wide ? ' accent' : ''}">
      <p class="kpilabel">${esc(t.label)}</p>
      <p class="kpivalue"${t.exact ? ` title="${esc(t.exact)}"` : ''}>${esc(t.value)}</p>
      <p class="kpinote${t.flag ? ' flag' : ''}">${t.delta || ''}${esc(t.note)}</p>
    </article>`).join('')}
  </section>`;
}

/** Trend pill against the previous window. Null previous means no basis. */
function delta(current, previous) {
  if (previous === null || previous === undefined) return '';
  if (!previous) {
    return current ? '<span class="delta up">new</span>' : '';
  }
  const change = Math.round(((current - previous) / previous) * 100);
  if (!change) return '<span class="delta flat">flat</span>';
  const dir = change > 0 ? 'up' : 'down';
  const arrow = change > 0 ? '&uarr;' : '&darr;';
  return `<span class="delta ${dir}">${arrow} ${Math.abs(change)}%</span>`;
}

/**
 * Twelve-month revenue bars. Hand-rolled SVG — no chart library reaches the
 * Worker, and this has to render the same in print and on a phone.
 */
function renderChart(months) {
  const peak = Math.max(...months.map((m) => m.revenue), 0);

  if (!peak) {
    return `<section class="card chart">
      <div class="cardhead"><h2>Revenue by month</h2></div>
      <p class="empty">No paid orders in the last 12 months.</p>
    </section>`;
  }

  const top = niceMax(peak);
  const W = 760, H = 240, L = 52, R = 12, T = 16, B = 34;
  const plotW = W - L - R, plotH = H - T - B;
  const slot = plotW / months.length;
  const barW = Math.min(38, slot * 0.56);

  const grid = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const y = T + plotH - plotH * f;
    return `<line class="grid" x1="${L}" y1="${y.toFixed(1)}" x2="${W - R}" y2="${y.toFixed(1)}"/>
      <text class="axis" x="${L - 10}" y="${(y + 3.5).toFixed(1)}" text-anchor="end">${esc(moneyShort(top * f))}</text>`;
  }).join('');

  const bars = months.map((m, i) => {
    const h = (m.revenue / top) * plotH;
    const x = L + slot * i + (slot - barW) / 2;
    const y = T + plotH - h;
    const isLast = i === months.length - 1;
    const title = `${monthLabel(m.key)} ${m.key.slice(0, 4)} — ${money(m.revenue, 'usd')}, ${m.orders} order${m.orders === 1 ? '' : 's'}`;

    return `<g class="bargroup"><title>${esc(title)}</title>
      <rect class="bar${isLast ? ' current' : ''}" x="${x.toFixed(1)}" y="${y.toFixed(1)}"
        width="${barW.toFixed(1)}" height="${Math.max(h, m.revenue ? 2 : 0).toFixed(1)}" rx="1"/>
      <text class="mon" x="${(x + barW / 2).toFixed(1)}" y="${H - 12}" text-anchor="middle">${esc(monthLabel(m.key))}</text>
    </g>`;
  }).join('');

  return `<section class="card chart">
    <div class="cardhead">
      <h2>Revenue by month</h2>
      <span class="cardnote">last 12 months, net of refunds</span>
    </div>
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Net revenue by month, last 12 months" preserveAspectRatio="none">
      ${grid}
      <line class="grid strong" x1="${L}" y1="${T + plotH}" x2="${W - R}" y2="${T + plotH}"/>
      ${bars}
    </svg>
  </section>`;
}

/** Rounds an axis top up to 1/2/2.5/5 × a power of ten so labels read clean. */
function niceMax(value) {
  const magnitude = Math.pow(10, Math.floor(Math.log10(value)));
  for (const step of [1, 2, 2.5, 5, 10]) {
    if (value <= magnitude * step) return magnitude * step;
  }
  return magnitude * 10;
}

function renderProducts(products, rangeLabel) {
  if (!products.length) {
    return `<section class="card">
      <div class="cardhead"><h2>Top products</h2></div>
      <p class="empty">Nothing sold in this window.</p>
    </section>`;
  }

  const peak = products[0].revenue || 1;

  return `<section class="card">
    <div class="cardhead">
      <h2>Top products</h2>
      <span class="cardnote">${esc(rangeLabel.toLowerCase())}</span>
    </div>
    <table class="mini">
      <tbody>
        ${products.map((p) => `<tr>
          <td class="pname">
            <span>${esc(p.name)}</span>
            <span class="track"><span class="fill" style="width:${((p.revenue / peak) * 100).toFixed(1)}%"></span></span>
          </td>
          <td class="num soft">${esc(String(p.units))}</td>
          <td class="num strong">${esc(moneyShort(p.revenue))}</td>
        </tr>`).join('')}
      </tbody>
    </table>
  </section>`;
}

/**
 * An attribute value that carries line breaks — the Pirate Ship address block.
 * esc() leaves a newline raw, which the parser does keep, but only as a
 * courtesy; the entity is what actually says "this is a line break".
 */
function attr(value) {
  return esc(value).replace(/\r?\n/g, '&#10;');
}

function renderQueue(queue, cashJobs = [], mailReady = true) {
  if (!queue.length && !cashJobs.length) {
    return `<section id="queue" class="card">
      <div class="cardhead"><h2>Ship queue</h2></div>
      <p class="empty">Nothing waiting. Every paid order is out the door.</p>
    </section>`;
  }

  const rows = queue.map((order) => {
    const a = order.shippingAddress || order.billingAddress || {};
    const items = (order.items || [])
      .map((i) => `${i.quantity || 1}&times; ${esc(i.name || '')}`)
      .join('<br>');

    // An Etsy order is on the list so it gets built on time, but it ships on
    // Etsy: no tick box for the Pirate Ship sheet, no tracking form, no email
    // button. Every one of those writes to Snipcart, which has never heard of
    // this order. The row is deliberately not given a data-token for the same
    // reason — the script can't act on a row it can't find.
    if (isEtsyOrder(order)) {
      return `<tr class="etsyrow">
      <td class="pick"></td>
      <td class="c-order">${etsyOrderLink(order)}</td>
      <td class="c-placed nowrap" data-label="Placed">${esc(tinyDate(order.creationDate))}</td>
      <td class="c-due nowrap" data-label="Ship by">${renderDue(order)}</td>
      <td class="c-cust">${esc(a.fullName || a.name || '')}
        <span class="soft block">${esc([a.city, a.province].filter(Boolean).join(', '))}</span></td>
      <td class="c-items items">${items}</td>
      <td class="c-weight num soft nowrap" data-label="Weight">&mdash;</td>
      <td class="c-total num strong" data-label="Total">${esc(money(grandTotal(order), order.currency))}</td>
      <td class="shipcell">
        <a class="btn tiny" href="${esc(order.etsyUrl || '#')}" target="_blank" rel="noopener noreferrer">Ship on Etsy &nearr;</a>
        ${order.manual
          // Added from a file, so nothing here hears when Etsy ships it. The
          // button is how it comes off; the next file would do it as well.
          ? `<button type="button" class="btn tiny ghost etsydone" data-etsy="${esc(order.token)}"
              data-what="${attr(String(order.invoiceNumber || order.token))}"
              title="Shipped it on Etsy? Takes it off the queue and the build list here.">Shipped &mdash; take off</button>`
          : '<span class="soft">Leaves this list once Etsy marks it shipped.</span>'}
      </td>
    </tr>`;
    }

    return `<tr data-token=""${esc(order.token)}" data-address="${attr(pirateShipAddressBlock(order))}">
      <td class="pick"><input type="checkbox" class="sel" value="${esc(order.token)}"
        aria-label="Select order ${esc(order.invoiceNumber || order.token)}"></td>
      <td class="c-order"><a class="mono" href="/packing-slip?token=${esc(order.token)}">${esc(order.invoiceNumber || order.token)}</a></td>
      <td class="c-placed nowrap" data-label="Placed">${esc(tinyDate(order.creationDate))}</td>
      <td class="c-due nowrap" data-label="Ship by">${renderDue(order)}</td>
      <td class="c-cust">${esc(a.fullName || a.name || order.email || '')}${mailButton(order, { ready: mailReady })}
        <span class="soft block">${esc([a.city, a.province].filter(Boolean).join(', '))}</span></td>
      <td class="c-items items">${items}</td>
      <td class="c-weight num soft nowrap" data-label="Weight">${esc(String(orderWeightOunces(order)))} oz</td>
      <td class="c-total num strong" data-label="Total">${esc(money(grandTotal(order), order.currency))}</td>
      <td class="shipcell">
        <button type="button" class="btn tiny label">Buy label &nearr;</button>
        <form class="shipform">
          <input type="text" name="tracking" placeholder="Tracking number"
            autocomplete="off" spellcheck="false" inputmode="numeric">
          <button type="submit" class="btn tiny">Ship</button>
        </form>
        <label class="notify" title="Only for a package sent without a Pirate Ship label &mdash; a label already emails the customer by itself.">
          <input type="checkbox" name="notify"> email the customer
        </label>
        <button type="button" class="btn tiny ghost handbtn"
          data-what="${attr(String(order.invoiceNumber || order.token))}"
          title="Handed it over in person &mdash; marks the order Delivered, no tracking number.">Hand delivered</button>
        <label class="notify" title="Sends the customer a thank-you with care notes and a review link. No tracking &mdash; there is no package.">
          <input type="checkbox" name="handnotify"> email them a thank-you
        </label>
      </td>
    </tr>`;
  }).join('');

  // Paid cash jobs ride at the bottom. There's no address to label and no
  // catalog lead time to date them by, so the row is just the reminder that
  // the work is owed, and the button that clears it.
  const jobRows = cashJobs.map((quote) => `<tr class="cashjob" data-quote="${esc(quote.id)}">
      <td class="pick"></td>
      <td class="c-order"><a class="mono" href="/dashboard/quote-print?id=${esc(quote.id)}"
        target="_blank" rel="noopener noreferrer">${esc(quote.id)}</a></td>
      <td class="c-placed nowrap">paid ${esc(tinyDate(quote.paidAt))}</td>
      <td class="c-due nowrap" data-label="Ship by"><span class="soft">&mdash;</span></td>
      <td class="c-cust">${esc(quote.customer)}${
        quote.department ? `<span class="soft block">${esc(quote.department)}</span>` : ''
      }</td>
      <td class="c-items items">${esc(quote.title)}
        <span class="pill cash">${quote.paidMethod === 'check' ? 'Check' : 'Cash'}</span>${
          quoteRefundState(quote) === 'partial'
            ? `<span class="pill refund" title="${esc(money(quoteRefunded(quote), 'usd'))} refunded">Part refund</span>`
            : ''
        }</td>
      <td class="c-weight num soft nowrap" data-label="Weight">&mdash;</td>
      <td class="c-total num strong" data-label="Total">${esc(money(quoteGrandTotal(quote), 'usd'))}</td>
      <td class="shipcell">
        <button type="button" class="btn tiny qhanded"
          data-id="${esc(quote.id)}" data-what="${esc(quote.title)}">Mark handed over</button>
        <button type="button" class="btn tiny ghost qrefund"
          data-id="${esc(quote.id)}" data-what="${esc(quote.title)}"
          data-left="${(quoteGrandTotal(quote) - quoteRefunded(quote)).toFixed(2)}">Refund</button>
        ${quoteRefundState(quote) === 'partial'
          ? `<button type="button" class="btn tiny ghost qunrefund"
               data-id="${esc(quote.id)}" data-what="${esc(quote.title)}">Undo refund</button>`
          : ''}
      </td>
    </tr>`).join('');

  const waiting = [
    queue.length ? `${queue.length} paid order${queue.length === 1 ? '' : 's'} waiting` : '',
    cashJobs.length ? `${cashJobs.length} cash job${cashJobs.length === 1 ? '' : 's'} to hand over` : '',
  ].filter(Boolean).join(' &middot; ');

  return `<section id="queue" class="card">
    <div class="cardhead">
      <h2>Ship queue</h2>
      <span class="cardnote">${waiting}${queue.length ? ' &middot; soonest deadline first' : ''}</span>
    </div>

    ${queue.some((o) => !isEtsyOrder(o)) ? `<div class="bulkbar">
      <label class="allbox"><input type="checkbox" id="selall"> Select all</label>
      <span class="selcount" id="selcount">0 selected</span>
      <span class="spacer"></span>
      <button type="button" class="btn" id="csvbtn" disabled>Download Pirate Ship CSV</button>
      <a class="btn ghost" href="${PIRATE_SHIP_URL}" target="_blank" rel="noopener noreferrer">Open Pirate Ship &nearr;</a>
    </div>
    <p class="hint">
      <strong>One order:</strong> hit <em>Buy label</em> on its row. That copies the
      address and opens Pirate Ship &mdash; press Ctrl+V there and the Ship To block
      fills itself in. Leave the customer's email on the label: that is what sends
      the tracking number back here on its own.
      <br>
      <strong>A batch:</strong> tick the orders, download the CSV, and upload it on
      Pirate Ship's spreadsheet screen. Map the columns once, on the first upload.
      <br>
      Weights are estimates &mdash; check them against a scale.
      <br>
      <strong>Handed it over in person:</strong> press <em>Hand delivered</em> on its row.
      Tick <em>email them a thank-you</em> first if you want the customer to get one.
      <button type="button" class="btn tiny ghost" id="handtestmail">Send me a test copy</button>
    </p>` : ''}

    <div class="scroll">
      <table class="grid">
        <thead><tr>
          <th class="pick"></th><th>Order</th><th>Placed</th><th>Ship by</th><th>Customer</th>
          <th>Items</th><th class="num">Weight</th><th class="num">Total</th><th>Tracking</th>
        </tr></thead>
        <tbody>${rows}${jobRows}</tbody>
      </table>
    </div>
  </section>`;
}

/**
 * The queue's deadline cell. The badge is the whole point — the date alone
 * makes you do arithmetic, and the number of days left is what decides which
 * order goes on the bench next.
 */
function renderDue(order) {
  const due = orderShipBy(order);
  if (!due) return '<span class="soft">&mdash;</span>';

  // The wording and the thresholds live in lib.js: the build list badges the
  // same dates, and the two cards have to call the same day late.
  const { label, tone } = dueCountdown(due);

  return `${esc(tinyDate(due))}
    <span class="due${tone ? ' ' + tone : ''}">${esc(label)}</span>`;
}

function renderTrackingPanel() {
  return `<section id="tracking" class="card">
    <div class="cardhead">
      <h2>Add tracking in bulk</h2>
      <span class="cardnote">marks each order shipped</span>
    </div>
    <p class="hint">
      Paste Pirate Ship's shipment list straight in &mdash; or type one order and
      tracking number per line. Each match gets its tracking number saved, flips to
      <strong>Shipped</strong>. Nobody is emailed from here: Snipcart only offers a
      tracking email when you set the number by hand in <em>its own</em> dashboard, and
      nothing typed here goes through that screen. The customer hears from Pirate Ship,
      an hour after the label is bought.
      <br>
      With the tracking BCC set up, labels report themselves back and nothing needs
      pasting here at all. This stays as the fallback for the ones that don't match.
      <br>
      Sent a package <strong>without</strong> a Pirate Ship label? Nothing has told the
      customer. Tick <em>email the customer</em> on that order's row and we send it
      ourselves &mdash; the same email Pirate Ship would have.
      <button type="button" class="btn tiny ghost" id="testmail">Send me a test copy</button>
    </p>
    <textarea id="pastebox" rows="6" spellcheck="false"
      placeholder="1042, 9400111899223197428374&#10;1043, 9400111899223197428381"></textarea>
    <div class="panelfoot">
      <button type="button" class="btn" id="pastebtn">Match &amp; mark shipped</button>
      <span class="soft" id="pastenote"></span>
    </div>
    <div id="pasteresult"></div>
  </section>`;
}

/* ------------------------------------------------------------------ quotes */

const QUOTE_TONE = { open: 'warn', paid: 'good', expired: 'bad', void: 'bad' };

/**
 * Bill a crew for a job that isn't in the catalog. The form builds the quote;
 * the table below is what's outstanding, so nothing sits forgotten.
 */
function renderQuotes(quotes, orders, discountRate = 0) {
  const rows = quotes.map((quote) => {
    const status = quoteStatus(quote, orders);
    const order = findQuoteOrder(quote.itemId, orders);
    const warnings = quoteWarnings(quote);
    const cash = quotePayment(quote) === 'cash';

    const who = `${esc(quote.customer)}${
      quote.department ? `<span class="soft block">${esc(quote.department)}</span>` : ''
    }`;

    // A paid quote points at its order — that's where the work is now.
    const link = order
      ? `<a class="mono" href="/packing-slip?token=${esc(order.token)}">${esc(order.invoiceNumber || order.token)}</a>`
      : `<a class="mono" href="/quote/${esc(quote.id)}" target="_blank" rel="noopener noreferrer">${esc(quote.id)}</a>`;

    // Nothing here sends mail on its own — "Email it" opens your own mail
    // client with the link already in the body, so the message comes from you
    // and lands in your sent folder like every other note to a crew.
    const print = `<a class="btn tiny ghost" href="/dashboard/quote-print?id=${esc(quote.id)}"
        target="_blank" rel="noopener noreferrer">Print</a>`;

    const actions = status === 'open'
      ? `${cash
             ? `<button type="button" class="btn tiny qpaid"
                  data-id="${esc(quote.id)}" data-what="${esc(quote.title)}"
                >Mark paid</button>`
             : quote.email ? `<button type="button" class="btn tiny qmail"
                  data-id="${esc(quote.id)}" data-email="${esc(quote.email)}"
                  data-who="${esc(quote.customer)}" data-what="${esc(quote.title)}"
                >Email it</button>` : ''}
         ${print}
         ${cash ? '' : `<button type="button" class="btn tiny ghost qcopy" data-id="${esc(quote.id)}">Copy link</button>`}
         <button type="button" class="btn tiny ghost qvoid" data-id="${esc(quote.id)}">Void</button>`
      // Only a cash job refunds from here. A card quote's money went through
      // Snipcart, and that's the only place it can be sent back from.
      : `${print}${cash && status === 'paid' && quoteRefundState(quote) !== 'full'
          ? `<button type="button" class="btn tiny ghost qrefund"
               data-id="${esc(quote.id)}" data-what="${esc(quote.title)}"
               data-left="${(quoteGrandTotal(quote) - quoteRefunded(quote)).toFixed(2)}">Refund</button>`
          : ''}${cash && quoteRefundState(quote) !== 'none'
          ? `<button type="button" class="btn tiny ghost qunrefund"
               data-id="${esc(quote.id)}" data-what="${esc(quote.title)}">Undo refund</button>`
          : ''}`;

    const refund = cash ? quoteRefundState(quote) : 'none';

    return `<tr data-quote="${esc(quote.id)}">
      <td>${link}</td>
      <td>${esc(quote.title)}
        ${cash ? '<span class="pill cash">Cash</span>' : ''}
        ${quote.taxExempt ? '<span class="pill exempt">Tax exempt</span>' : ''}
        ${warnings.map((w) => `<span class="pill bad" title="${esc(w)}">Cert</span>`).join('')}</td>
      <td>${who}</td>
      <td class="nowrap">${esc(tinyDate(quote.createdAt))}</td>
      <td class="nowrap">${esc(tinyDate(quote.expiresAt))}</td>
      <td class="num strong">${esc(money(quoteGrandTotal(quote), 'usd'))}</td>
      <td><span class="pill ${QUOTE_TONE[status]}">${status === 'void' ? 'Voided' : esc(status[0].toUpperCase() + status.slice(1))}</span>${
        refund === 'none' ? '' : `<span class="pill refund" title="${esc(money(quoteRefunded(quote), 'usd'))} refunded">${
          refund === 'full' ? 'Refunded' : 'Part refund'}</span>`
      }</td>
      <td class="qactions">${actions}</td>
    </tr>`;
  }).join('');

  const flagged = quotes.filter((q) => quoteWarnings(q).length);

  return `<section id="quotes" class="card">
    <div class="cardhead">
      <h2>Quotes</h2>
      <span class="cardnote">custom jobs billed outside the catalog</span>
    </div>

    <p class="hint">
      Build the quote, send the crew the link. They pay through the normal
      checkout, so it lands as an ordinary order &mdash; ship queue, packing slip
      and tracking all work from there. Links die after the expiry you set.
    </p>
    <p class="hint">
      Set it to cash and there's no checkout: print the invoice off the row
      below, hand it over, and mark it paid when the money's in. Nothing lands
      in Snipcart, so the printed sheet is the record &mdash; keep a copy. Once
      it's paid it sits in the Ship queue until you mark it handed over, and it
      shows under All orders. Hand money back on one? Hit <em>Refund</em> on its
      row so the revenue numbers stop counting it. Typed it wrong? <em>Undo
      refund</em> takes back the last one.
    </p>

    ${discountRate ? `<p class="banner">
      The ${Math.round(discountRate * 100)}% storewide sale is on, so a new quote's
      button carries a grossed-up price and Snipcart's discount lands the total
      on your number. This follows the Sale banner card: when that sale ends,
      new quotes go back to face value on their own. Quotes already sent keep
      the arithmetic they were built with &mdash; void any you don't want paid
      at the old rate.
    </p>` : ''}

    ${flagged.length ? banner(
      `${flagged.length} quote${flagged.length === 1 ? '' : 's'} with a certificate problem — check the Cert flag below.`
    ) : ''}

    <form id="quoteform" class="qform">
      <div class="qgrid">
        <label class="qfield qwide">
          <span>What is it</span>
          <input type="text" name="title" required maxlength="120"
            placeholder="12 Memorial Radio Straps — Station 4">
        </label>
        <label class="qfield">
          <span>Contact name</span>
          <input type="text" name="customer" required maxlength="120" placeholder="Lt. Dana Reyes">
        </label>
        <label class="qfield">
          <span>Department <em>(optional)</em></span>
          <input type="text" name="department" maxlength="160" placeholder="Lakeland Fire Department">
        </label>
        <label class="qfield">
          <span>Their email <em>(optional)</em></span>
          <input type="email" name="email" maxlength="160" placeholder="dreyes@example.gov">
        </label>
        <label class="qfield qnarrow">
          <span>Good for</span>
          <select name="expiryDays">
            <option value="14">14 days</option>
            <option value="30" selected>30 days</option>
            <option value="60">60 days</option>
            <option value="90">90 days</option>
          </select>
        </label>
      </div>

      <div class="qpay">
        <span class="qpaylabel">How they pay</span>
        <div class="qpayopts">
          <label class="qradio">
            <input type="radio" name="payment" value="card" checked>
            <span><b>Card</b> &mdash; send the link, they pay online</span>
          </label>
          <label class="qradio">
            <input type="radio" name="payment" value="cash">
            <span><b>Cash or check</b> &mdash; settled in person, print the invoice</span>
          </label>
        </div>
        <div class="qgrid qcashfields" id="qcashfields" hidden>
          <label class="qfield qnarrow">
            <span>Sales tax <em>(percent &mdash; blank for none)</em></span>
            <input type="number" name="taxRatePercent" min="0" max="15" step="0.001" placeholder="7">
          </label>
        </div>
        <p class="hint qcashhint" id="qcashhint" hidden>
          Checkout works the tax out on a card order. Nothing does that for cash
          &mdash; what goes in here is what prints on the invoice and what you collect.
        </p>
      </div>

      <div class="qlines" id="qlines">
        <div class="qlinehead">
          <span>Line item</span><span class="num">Qty</span><span class="num">Unit price</span><span></span>
        </div>
      </div>
      <button type="button" class="btn tiny ghost" id="qaddline">Add line</button>

      <label class="qfield qwide qnotes">
        <span>Build notes <em>(shown to the customer)</em></span>
        <textarea name="notes" rows="3" maxlength="2000"
          placeholder="Black bridle, white stitch, each strap stamped with the man's last name and badge number. List attached."></textarea>
      </label>

      <div class="qexempt">
        <label class="qcheck">
          <input type="checkbox" name="taxExempt" id="qexempt">
          <span>Tax exempt &mdash; certificate on file</span>
        </label>
        <p class="hint qexempthint">
          Only tick this once you have their exemption certificate in hand. The
          checkout charges no sales tax and the quote shows the certificate on
          its face, so the number below is what you'd stand behind in an audit.
        </p>
        <div class="qgrid qexemptfields" id="qexemptfields" hidden>
          <label class="qfield">
            <span>Entity on the certificate</span>
            <input type="text" name="exemptEntity" maxlength="200" placeholder="City of Lakeland Fire Department">
          </label>
          <label class="qfield">
            <span>Certificate number</span>
            <input type="text" name="exemptCertNumber" maxlength="60" placeholder="85-8012345678C-9">
          </label>
          <label class="qfield qnarrow">
            <span>Valid through</span>
            <input type="text" name="exemptExpires" maxlength="40" placeholder="2027-12-31">
          </label>
        </div>
      </div>

      <div class="panelfoot">
        <button type="submit" class="btn" id="qcreate">Create quote</button>
        <span class="soft" id="qtotal">No lines yet</span>
      </div>
      <div id="qresult"></div>
    </form>

    ${quotes.length ? `<div class="scroll qtable">
      <table class="grid">
        <thead><tr>
          <th>Quote</th><th>What</th><th>Customer</th><th>Sent</th>
          <th>Expires</th><th class="num">Total</th><th>Status</th><th></th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>` : '<p class="empty">No quotes yet.</p>'}
  </section>`;
}

const STATUS_TONE = {
  Shipped: 'good',
  Delivered: 'done',
  Cancelled: 'bad',
  Disputed: 'bad',
  Pending: 'warn',
  InProgress: 'warn',
  Processed: 'warn',
};

function statusPill(order) {
  const raw = order.status || 'Unknown';
  const tone = STATUS_TONE[raw] || 'warn';
  // "InProgress" reads as "In Progress" without touching Snipcart's own wording.
  const label = raw.replace(/([a-z])([A-Z])/g, '$1 $2');
  return `<span class="pill ${tone}">${esc(label)}</span>`;
}

/** Past this many rows the table is scroll fodder, not information. */
const ORDER_ROW_CAP = 400;

function renderOrders(allOrders, rangeLabel, cashJobs = [], mailReady = true) {
  if (!allOrders.length && !cashJobs.length) {
    return `<section id="orders" class="card">
      <div class="cardhead"><h2>All orders</h2></div>
      <p class="empty">No orders in this window.</p>
    </section>`;
  }

  // Paid cash jobs slot in by the day the money came in, so the list still
  // reads newest first with no second table to check.
  const entries = [
    ...allOrders.map((order) => ({ at: placedAt(order), order })),
    ...cashJobs.map((quote) => ({ at: Date.parse(quote.paidAt) || 0, quote })),
  ].sort((a, b) => b.at - a.at);
  const shown = entries.slice(0, ORDER_ROW_CAP);
  const hidden = entries.length - shown.length;
  const orders = shown.filter((e) => e.order).map((e) => e.order);
  const jobs = shown.filter((e) => e.quote).map((e) => e.quote);

  const jobBucket = (quote) => (quoteRefundState(quote) === 'full' ? 'refunded'
    : quote.handedOverAt ? 'shipped' : 'open');

  const jobRow = (quote) => {
    const done = !!quote.handedOverAt;
    const refund = quoteRefundState(quote);
    const refundTag = refund === 'none' ? '' :
      `<span class="pill refund" title="${esc(money(quoteRefunded(quote), 'usd'))} refunded">${
        refund === 'full' ? 'Refunded' : 'Part refund'
      }</span>`;
    return `<tr data-bucket="${jobBucket(quote)}" data-refund="${refund}"${refund === 'full' ? ' hidden' : ''}>
      <td><a class="mono" href="/dashboard/quote-print?id=${esc(quote.id)}"
        target="_blank" rel="noopener noreferrer">${esc(quote.id)}</a></td>
      <td class="nowrap">${esc(shortDate(quote.paidAt))}</td>
      <td>${esc(quote.customer)}</td>
      <td class="num soft">&mdash;</td>
      <td class="num strong">${esc(money(quoteGrandTotal(quote), 'usd'))}</td>
      <td><span class="pill ${done ? 'good' : 'warn'}">${done ? 'Handed over' : 'To hand over'}</span>${refundTag}</td>
      <td class="soft">${quote.paidMethod === 'check' ? 'Check' : 'Cash'} &middot; quote</td>
      <td><span class="soft">&mdash;</span></td>
    </tr>`;
  };

  const orderRow = (order) => {
    const a = order.shippingAddress || order.billingAddress || {};
    const refund = refundState(order);

    // One primary state per row. Refund is tracked separately because a
    // partially refunded order is still open, shipped or unpaid underneath.
    const bucket = isCancelled(order) ? 'cancelled'
      : refund === 'full' ? 'refunded'
      : isShipped(order) ? 'shipped'
      : needsShipping(order) ? 'open' : 'unpaid';

    const tracking = order.trackingNumber
      ? `<a class="mono" href="${esc(order.trackingUrl || '#')}" target="_blank" rel="noopener noreferrer">${esc(order.trackingNumber)}</a>`
      : '<span class="soft">&mdash;</span>';

    const refundTag = refund === 'none' ? '' :
      `<span class="pill refund" title="${esc(money(Number(order.refundsAmount) || 0, order.currency))} refunded">${
        refund === 'full' ? 'Refunded' : 'Part refund'
      }</span>`;

    // Delivered with no tracking number is what the Hand delivered button
    // leaves behind, so that's the only state offered a way back.
    const undo = order.status === 'Delivered' && !String(order.trackingNumber || '').trim()
      ? `<button type="button" class="btn tiny ghost handundo" data-token="${esc(order.token)}"
          data-what="${attr(String(order.invoiceNumber || order.token))}"
          title="Hand delivered by mistake? Puts it back on the ship queue.">Undo</button>`
      : '';

    // Refunded and cancelled orders start hidden — see ACTIVE_BUCKETS below.
    const startsHidden = bucket === 'refunded' || bucket === 'cancelled';

    // Same columns, same buckets, so the filter chips count it like any
    // other. What it leaves out is what only works on a Snipcart order: the
    // packing slip, the Email button and Undo.
    if (isEtsyOrder(order)) {
      const number = String(order.trackingNumber || '').trim();
      return `<tr data-bucket="${bucket}" data-refund="${refund}"${startsHidden ? ' hidden' : ''}>
      <td>${etsyOrderLink(order)}</td>
      <td class="nowrap">${esc(shortDate(order.creationDate))}</td>
      <td>${esc(a.fullName || a.name || '')}</td>
      <td class="num">${esc(String((order.items || []).reduce((n, i) => n + (Number(i.quantity) || 1), 0)))}</td>
      <td class="num strong">${esc(money(grandTotal(order), order.currency))}</td>
      <td>${statusPill(order)}${refundTag}</td>
      <td class="soft">${esc(order.paymentStatus || '')} &middot; Etsy</td>
      <td>${number ? `<span class="mono">${esc(number)}</span>` : '<span class="soft">&mdash;</span>'}</td>
    </tr>`;
    }

    return `<tr data-bucket="${bucket}" data-refund="${refund}"${startsHidden ? ' hidden' : ''}>
      <td><a class="mono" href="/packing-slip?token=${esc(order.token)}">${esc(order.invoiceNumber || order.token)}</a></td>
      <td class="nowrap">${esc(shortDate(order.creationDate))}</td>
      <td>${esc(a.fullName || a.name || order.email || '')}${mailButton(order, { ready: mailReady })}</td>
      <td class="num">${esc(String((order.items || []).reduce((n, i) => n + (Number(i.quantity) || 1), 0)))}</td>
      <td class="num strong">${esc(money(grandTotal(order), order.currency))}</td>
      <td>${statusPill(order)}${refundTag}${undo}</td>
      <td class="soft">${esc((order.paymentStatus || '').replace(/([a-z])([A-Z])/g, '$1 $2'))}</td>
      <td>${tracking}</td>
    </tr>`;
  };

  const rows = shown.map((e) => (e.order ? orderRow(e.order) : jobRow(e.quote))).join('');

  // Counts come off the same predicates the rows use, so a chip never promises
  // rows the filter won't show.
  const tally = (test) => orders.filter(test).length;
  const jobTally = (test) => jobs.filter(test).length;
  const filters = [
    ['active', 'Active', tally((o) => !isCancelled(o) && refundState(o) !== 'full')
      + jobTally((q) => jobBucket(q) !== 'refunded')],
    ['open', 'Needs shipping', tally(needsShipping) + jobTally((q) => jobBucket(q) === 'open')],
    ['shipped', 'Shipped', tally((o) => isShipped(o) && !isCancelled(o) && refundState(o) !== 'full')
      + jobTally((q) => jobBucket(q) === 'shipped')],
    ['refunded', 'Refunded', tally((o) => refundState(o) !== 'none')
      + jobTally((q) => quoteRefundState(q) !== 'none')],
    ['cancelled', 'Cancelled', tally(isCancelled)],
    ['all', 'All', shown.length],
  ];

  return `<section id="orders" class="card">
    <div class="cardhead">
      <h2>All orders</h2>
      <span class="cardnote">${allOrders.length} in ${esc(rangeLabel.toLowerCase())}${
        cashJobs.length ? ` &middot; plus ${cashJobs.length} cash job${cashJobs.length === 1 ? '' : 's'}` : ''
      }${
        hidden ? ` &middot; newest ${shown.length} shown` : ''
      }</span>
    </div>
    <div class="filters" id="filters">
      ${filters.map(([key, label, count], i) =>
        `<button type="button" class="chip${i === 0 ? ' on' : ''}" data-filter="${key}"${
          count ? '' : ' disabled'
        }>${esc(label)}<span class="chipnum">${count}</span></button>`
      ).join('')}
    </div>
    <div class="scroll">
      <table class="grid">
        <thead><tr>
          <th>Order</th><th>Placed</th><th>Customer</th><th class="num">Items</th>
          <th class="num">Total</th><th>Status</th><th>Payment</th><th>Tracking</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </section>`;
}

function banner(text) {
  return `<p class="banner">${esc(text)}</p>`;
}

/* ------------------------------------------------------------------ client */

export const DASHBOARD_SCRIPT = `
(function(){
  var toastEl = document.getElementById('toast');
  var toastTimer;
  function toast(msg, bad){
    toastEl.textContent = msg;
    toastEl.className = 'toast show' + (bad ? ' bad' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function(){ toastEl.className = 'toast'; }, 5000);
  }

  function post(path, body){
    return fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-rawhide-dashboard': '1' },
      body: JSON.stringify(body)
    }).then(function(res){
      return res.json().catch(function(){ return {}; }).then(function(data){
        if (!res.ok || data.error) throw new Error(data.error || ('Request failed (' + res.status + ')'));
        return data;
      });
    });
  }

  /* ---- selection + Pirate Ship export ---- */

  var boxes = [].slice.call(document.querySelectorAll('.sel'));
  var selAll = document.getElementById('selall');
  var selCount = document.getElementById('selcount');
  var csvBtn = document.getElementById('csvbtn');

  function selected(){
    return boxes.filter(function(b){ return b.checked && b.offsetParent !== null; })
      .map(function(b){ return b.value; });
  }

  function syncSelection(){
    if (!selCount) return;
    var n = selected().length;
    selCount.textContent = n + ' selected';
    csvBtn.disabled = n === 0;
    csvBtn.textContent = n ? 'Download Pirate Ship CSV (' + n + ')' : 'Download Pirate Ship CSV';
    if (selAll) selAll.checked = n > 0 && n === boxes.length;
  }

  boxes.forEach(function(b){ b.addEventListener('change', syncSelection); });
  if (selAll) selAll.addEventListener('change', function(){
    boxes.forEach(function(b){ b.checked = selAll.checked; });
    syncSelection();
  });
  syncSelection();

  if (csvBtn) csvBtn.addEventListener('click', function(){
    var tokens = selected();
    if (!tokens.length) return;
    csvBtn.disabled = true;
    var label = csvBtn.textContent;
    csvBtn.textContent = 'Building…';

    fetch('/dashboard/pirate-ship.csv', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-rawhide-dashboard': '1' },
      body: JSON.stringify({ tokens: tokens })
    }).then(function(res){
      if (!res.ok) throw new Error('Export failed (' + res.status + ')');
      return res.blob();
    }).then(function(blob){
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'pirate-ship-' + tokens.length + '-orders.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function(){ URL.revokeObjectURL(url); }, 30000);
      toast(tokens.length + ' address' + (tokens.length === 1 ? '' : 'es') + ' exported. Upload it on Pirate Ship.');
    }).catch(function(err){
      toast(err.message, true);
    }).then(function(){
      csvBtn.textContent = label;
      syncSelection();
    });
  });

  /* ---- one order, straight to a Pirate Ship label ---- */

  /*
   * Pirate Ship takes no order in the URL, so the address rides the clipboard.
   * Their single-label screen opens its paste field on Ctrl+V, so this is one
   * click here and one paste there.
   *
   * The copy has to be fired and the tab opened in the same click, without an
   * await in between, or the browser stops treating the open as user-initiated
   * and blocks it as a popup.
   */
  function copyText(text){
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function(resolve, reject){
      var box = document.createElement('textarea');
      box.value = text;
      box.setAttribute('readonly', '');
      box.style.position = 'fixed';
      box.style.opacity = '0';
      document.body.appendChild(box);
      box.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
      box.remove();
      ok ? resolve() : reject(new Error('Copy blocked'));
    });
  }

  document.addEventListener('click', function(event){
    var btn = event.target.closest('.btn.label');
    if (!btn) return;

    var row = btn.closest('tr');
    var address = row && row.getAttribute('data-address');
    if (!address) { toast('No shipping address on that order.', true); return; }

    var copied = copyText(address);
    window.open(${JSON.stringify(PIRATE_SHIP_SINGLE_URL)}, '_blank', 'noopener');

    copied.then(function(){
      toast('Address copied. Press Ctrl+V on Pirate Ship.');
    }).catch(function(){
      toast('Could not reach the clipboard — copy the address by hand.', true);
    });
  });

  /* ---- one order, handed over in person ---- */

  document.addEventListener('click', function(event){
    var btn = event.target.closest('.handbtn');
    if (!btn) return;
    var row = btn.closest('tr');
    var notifyBox = row.querySelector('input[name=handnotify]');
    var notify = !!(notifyBox && notifyBox.checked);
    if (!confirm('Mark order ' + btn.getAttribute('data-what') + ' hand delivered? It comes off the ship queue as Delivered' +
      (notify ? ', and the customer is emailed a thank-you.' : '. Nobody is emailed.'))) return;

    btn.disabled = true;
    btn.textContent = '…';

    // No reload afterwards: the row stays, dimmed, with an Undo button on it,
    // so a wrong click can be taken back right where it happened.
    post('/dashboard/api/hand-delivered', { token: row.getAttribute('data-token'), notify: notify })
      .then(function(data){
        row.classList.add('handed');
        btn.classList.remove('handbtn');
        btn.classList.add('handundo');
        btn.disabled = false;
        btn.textContent = 'Undo';
        if (data.emailError) toast('Marked delivered, but the email failed: ' + data.emailError, true);
        else if (data.emailed) toast('Marked delivered and the customer has been emailed. Wrong order? Press Undo on its row.');
        else toast('Marked delivered. Nobody was emailed. Wrong order? Press Undo on its row.');
      })
      .catch(function(err){
        btn.disabled = false;
        btn.textContent = 'Hand delivered';
        toast(err.message, true);
      });
  });

  /* ---- take a hand delivery back ---- */

  document.addEventListener('click', function(event){
    var btn = event.target.closest('.handundo');
    if (!btn) return;
    var row = btn.closest('tr');
    var token = btn.getAttribute('data-token') || row.getAttribute('data-token');
    var what = btn.getAttribute('data-what');
    if (!confirm('Undo hand delivered on order ' + what + '? It goes back on the ship queue. (A thank-you email that already went out stays sent.)')) return;

    btn.disabled = true;
    btn.textContent = '…';

    post('/dashboard/api/hand-delivered/undo', { token: token })
      .then(function(){
        toast('Order ' + what + ' is back on the ship queue.');
        setTimeout(function(){ location.reload(); }, 1000);
      })
      .catch(function(err){
        btn.disabled = false;
        btn.textContent = 'Undo';
        toast(err.message, true);
      });
  });

  /* ---- one order, one tracking number ---- */

  document.addEventListener('submit', function(event){
    var form = event.target.closest('.shipform');
    if (!form) return;
    event.preventDefault();

    var row = form.closest('tr');
    var input = form.querySelector('input[name=tracking]');
    var button = form.querySelector('button');
    var tracking = (input.value || '').trim();
    if (!tracking) { input.focus(); return; }

    button.disabled = true;
    button.textContent = '…';

    var notifyBox = row.querySelector('input[name=notify]');
    var notify = !!(notifyBox && notifyBox.checked);

    post('/dashboard/api/ship', {
      token: row.getAttribute('data-token'),
      trackingNumber: tracking,
      notify: notify
    })
      .then(function(data){
        row.classList.add('shipped');
        button.textContent = 'Shipped';
        if (data.emailError) toast('Marked shipped, but the email failed: ' + data.emailError, true);
        else if (data.emailed) toast('Marked shipped and the customer has been emailed.');
        else toast('Marked shipped. Nobody was emailed from here.');
        setTimeout(function(){ location.reload(); }, 1200);
      })
      .catch(function(err){
        button.disabled = false;
        button.textContent = 'Ship';
        toast(err.message, true);
      });
  });

  /* ---- see the shipped email without shipping anything ---- */

  var testMail = document.getElementById('testmail');
  if (testMail) testMail.addEventListener('click', function(){
    testMail.disabled = true;
    var label = testMail.textContent;
    testMail.textContent = 'Sending…';

    post('/dashboard/api/ship-test', {})
      .then(function(data){ toast('Test sent to ' + data.to + '.'); })
      .catch(function(err){ toast(err.message, true); })
      .then(function(){
        testMail.disabled = false;
        testMail.textContent = label;
      });
  });

  /* ---- see the hand-delivered thank-you without delivering anything ---- */

  var handTest = document.getElementById('handtestmail');
  if (handTest) handTest.addEventListener('click', function(){
    handTest.disabled = true;
    var label = handTest.textContent;
    handTest.textContent = 'Sending…';

    post('/dashboard/api/hand-delivered-test', {})
      .then(function(data){ toast('Test sent to ' + data.to + '.'); })
      .catch(function(err){ toast(err.message, true); })
      .then(function(){
        handTest.disabled = false;
        handTest.textContent = label;
      });
  });

  /* ---- bulk tracking paste ---- */

  var pasteBtn = document.getElementById('pastebtn');
  if (pasteBtn) pasteBtn.addEventListener('click', function(){
    var box = document.getElementById('pastebox');
    var out = document.getElementById('pasteresult');
    var text = (box.value || '').trim();
    if (!text) { box.focus(); return; }

    pasteBtn.disabled = true;
    pasteBtn.textContent = 'Matching…';
    out.innerHTML = '';

    post('/dashboard/api/ship-batch', { text: text })
      .then(function(data){
        var parts = [];
        if (data.shipped && data.shipped.length) {
          parts.push('<p class="ok">Shipped ' + data.shipped.length + ': ' +
            data.shipped.map(function(s){ return s.invoiceNumber; }).join(', ') + '</p>');
        }
        if (data.failed && data.failed.length) {
          parts.push('<p class="err">Failed ' + data.failed.length + ': ' +
            data.failed.map(function(f){ return f.invoiceNumber + ' (' + f.error + ')'; }).join('; ') + '</p>');
        }
        if (data.unmatched && data.unmatched.length) {
          parts.push('<p class="err">No matching order for ' + data.unmatched.length +
            ' line' + (data.unmatched.length === 1 ? '' : 's') + ': ' +
            data.unmatched.map(function(u){ return u.trackingNumber; }).join(', ') +
            '. Add the order number to those lines.</p>');
        }
        if (!parts.length) parts.push('<p class="err">No tracking numbers found in that paste.</p>');
        out.innerHTML = parts.join('');

        if (data.shipped && data.shipped.length) {
          toast('Shipped ' + data.shipped.length + ' order' + (data.shipped.length === 1 ? '' : 's') + '.');
          setTimeout(function(){ location.reload(); }, 2500);
        }
      })
      .catch(function(err){ toast(err.message, true); })
      .then(function(){
        pasteBtn.disabled = false;
        pasteBtn.textContent = 'Match & mark shipped';
      });
  });

  /* ---- quote builder ---- */

  var qLines = document.getElementById('qlines');
  var qForm = document.getElementById('quoteform');

  function money(n){
    return '$' + (Math.round(n * 100) / 100).toFixed(2).replace(/\\B(?=(\\d{3})+(?!\\d))/g, ',');
  }

  function addLine(){
    var row = document.createElement('div');
    row.className = 'qline';
    row.innerHTML =
      '<input type="text" class="qdesc" maxlength="200" placeholder="Fully custom radio strap, black bridle, name + badge no.">' +
      '<input type="number" class="qqty num" min="1" max="999" step="1" value="1">' +
      '<input type="number" class="qprice num" min="0.01" max="100000" step="0.01" placeholder="0.00">' +
      '<button type="button" class="qdrop" title="Remove line" aria-label="Remove line">&times;</button>';
    qLines.appendChild(row);
    return row;
  }

  function lineData(){
    return [].slice.call(qLines.querySelectorAll('.qline')).map(function(row){
      return {
        description: row.querySelector('.qdesc').value.trim(),
        quantity: Number(row.querySelector('.qqty').value),
        unitPrice: Number(row.querySelector('.qprice').value)
      };
    }).filter(function(l){ return l.description || l.unitPrice; });
  }

  function cashPicked(){
    var picked = document.querySelector('input[name=payment]:checked');
    return !!picked && picked.value === 'cash';
  }

  function taxRate(){
    if (!cashPicked() || document.getElementById('qexempt').checked) return 0;
    var field = document.querySelector('input[name=taxRatePercent]');
    var pct = Number(field && field.value);
    return isFinite(pct) && pct > 0 ? pct : 0;
  }

  function syncTotal(){
    var lines = lineData();
    var total = lines.reduce(function(sum, l){
      return sum + (Math.round((l.quantity || 0) * (l.unitPrice || 0) * 100) / 100);
    }, 0);
    var note = document.getElementById('qtotal');
    if (!note) return;
    var rate = taxRate();
    var tax = Math.round(total * rate) / 100;
    note.textContent = lines.length
      ? (cashPicked() ? 'They hand over ' : 'Customer pays ') + money(total + tax) +
        (tax ? ' (' + money(total) + ' + ' + money(tax) + ' tax)' : '')
      : 'No lines yet';
  }

  // Tax is a cash-only field, and an exempt sale has none either way — so the
  // one place that decides whether it's on screen is also the one place that
  // decides whether it counts.
  function syncPayment(){
    var cash = cashPicked();
    var exempt = document.getElementById('qexempt').checked;
    document.getElementById('qcashfields').hidden = !cash || exempt;
    document.getElementById('qcashhint').hidden = !cash || exempt;
    syncTotal();
  }

  if (qLines) {
    addLine();
    document.getElementById('qaddline').addEventListener('click', function(){
      addLine().querySelector('.qdesc').focus();
    });
    qLines.addEventListener('click', function(event){
      var drop = event.target.closest('.qdrop');
      if (!drop) return;
      // Never leave the form with nothing to type into.
      if (qLines.querySelectorAll('.qline').length > 1) drop.closest('.qline').remove();
      else drop.closest('.qline').querySelectorAll('input').forEach(function(i){ i.value = i.classList.contains('qqty') ? '1' : ''; });
      syncTotal();
    });
    qLines.addEventListener('input', syncTotal);
  }

  var exemptBox = document.getElementById('qexempt');
  if (exemptBox) exemptBox.addEventListener('change', function(){
    var fields = document.getElementById('qexemptfields');
    fields.hidden = !exemptBox.checked;
    // Required only while they're in play, or the form can't submit unexempt.
    fields.querySelectorAll('input').forEach(function(input){
      if (input.name !== 'exemptExpires') input.required = exemptBox.checked;
    });
    syncPayment();
  });

  [].slice.call(document.querySelectorAll('input[name=payment]')).forEach(function(radio){
    radio.addEventListener('change', syncPayment);
  });
  var taxField = document.querySelector('input[name=taxRatePercent]');
  if (taxField) taxField.addEventListener('input', syncTotal);
  if (qForm) syncPayment();

  if (qForm) qForm.addEventListener('submit', function(event){
    event.preventDefault();
    var btn = document.getElementById('qcreate');
    var out = document.getElementById('qresult');
    var data = new FormData(qForm);

    btn.disabled = true;
    btn.textContent = 'Creating…';
    out.innerHTML = '';

    post('/dashboard/api/quote', {
      title: data.get('title'),
      customer: data.get('customer'),
      department: data.get('department'),
      email: data.get('email'),
      notes: data.get('notes'),
      expiryDays: data.get('expiryDays'),
      payment: data.get('payment'),
      taxRatePercent: data.get('taxRatePercent'),
      taxExempt: !!data.get('taxExempt'),
      exemptEntity: data.get('exemptEntity'),
      exemptCertNumber: data.get('exemptCertNumber'),
      exemptExpires: data.get('exemptExpires'),
      lines: lineData()
    }).then(function(res){
      out.innerHTML = res.payment === 'cash'
        ? '<p class="ok">Invoice ready. Print it and hand it over:</p>' +
          '<div class="qlink"><a class="btn tiny" target="_blank" rel="noopener noreferrer" ' +
          'href="/dashboard/quote-print?id=' + res.id + '">Print invoice</a></div>'
        : '<p class="ok">Quote ready. Send them this link:</p>' +
          '<div class="qlink"><input type="text" readonly value="' + res.url + '">' +
          '<button type="button" class="btn tiny" id="qcopynew">Copy</button></div>';
      var copyNew = document.getElementById('qcopynew');
      if (copyNew) copyNew.addEventListener('click', function(){ copy(res.url); });
      toast((res.payment === 'cash' ? 'Invoice' : 'Quote') + ' created for ' + money(res.grandTotal) + '.');
      // Long enough to hit Print before the table below refreshes under it.
      setTimeout(function(){ location.reload(); }, res.payment === 'cash' ? 12000 : 4000);
    }).catch(function(err){
      out.innerHTML = '<p class="err">' + err.message + '</p>';
      toast(err.message, true);
    }).then(function(){
      btn.disabled = false;
      btn.textContent = 'Create quote';
    });
  });

  function copy(text){
    // clipboard.writeText needs a secure context; the prompt is the fallback
    // that still works if the dashboard is ever opened over plain http.
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(function(){ toast('Link copied.'); });
    } else {
      window.prompt('Copy this link:', text);
    }
  }

  document.addEventListener('click', function(event){
    var copyBtn = event.target.closest('.qcopy');
    if (copyBtn) {
      copy(location.origin + '/quote/' + copyBtn.getAttribute('data-id'));
      return;
    }

    var mailBtn = event.target.closest('.qmail');
    if (mailBtn) {
      var link = location.origin + '/quote/' + mailBtn.getAttribute('data-id');
      var who = mailBtn.getAttribute('data-who').split(' ').pop();
      var body = who + ',\\n\\n' +
        'Here is the quote for ' + mailBtn.getAttribute('data-what') + '.\\n\\n' +
        link + '\\n\\n' +
        'Everything is on that page. When you are ready, the button at the ' +
        'bottom takes the payment and we get started.\\n\\n' +
        'Any changes, just tell me and I will send a new one.\\n\\n' +
        'Rawhide City Leather\\n';
      window.location.href = 'mailto:' + encodeURIComponent(mailBtn.getAttribute('data-email')) +
        '?subject=' + encodeURIComponent('Quote — ' + mailBtn.getAttribute('data-what')) +
        '&body=' + encodeURIComponent(body);
      return;
    }

    var paidBtn = event.target.closest('.qpaid');
    if (paidBtn) {
      var how = window.prompt(
        'Mark "' + paidBtn.getAttribute('data-what') + '" paid. Type cash or check:', 'cash');
      if (how === null) return;
      how = how.trim().toLowerCase();
      if (how !== 'cash' && how !== 'check') { toast('Type cash or check.', true); return; }

      paidBtn.disabled = true;
      post('/dashboard/api/quote/paid', { id: paidBtn.getAttribute('data-id'), method: how })
        .then(function(){
          toast('Marked paid.');
          setTimeout(function(){ location.reload(); }, 900);
        })
        .catch(function(err){
          paidBtn.disabled = false;
          toast(err.message, true);
        });
      return;
    }

    var refundBtn = event.target.closest('.qrefund');
    if (refundBtn) {
      var left = refundBtn.getAttribute('data-left');
      var typed = window.prompt(
        'Refund on "' + refundBtn.getAttribute('data-what') + '". How much did you hand back? ' +
        'This only records it. $' + left + ' is the full amount left.', left);
      if (typed === null) return;
      var amount = Number(typed.replace(/[^0-9.]/g, ''));
      if (!(amount > 0)) { toast('Type a dollar amount.', true); return; }

      refundBtn.disabled = true;
      post('/dashboard/api/quote/refund', { id: refundBtn.getAttribute('data-id'), amount: amount })
        .then(function(){
          toast('Refund recorded.');
          setTimeout(function(){ location.reload(); }, 900);
        })
        .catch(function(err){
          refundBtn.disabled = false;
          toast(err.message, true);
        });
      return;
    }

    var unrefundBtn = event.target.closest('.qunrefund');
    if (unrefundBtn) {
      if (!confirm('Undo the last refund on "' + unrefundBtn.getAttribute('data-what') + '"? The money goes back into your revenue numbers.')) return;

      unrefundBtn.disabled = true;
      post('/dashboard/api/quote/refund-undo', { id: unrefundBtn.getAttribute('data-id') })
        .then(function(data){
          toast('Took back the ' + money(data.undone) + ' refund.' +
            (data.refundedAmount ? ' ' + money(data.refundedAmount) + ' is still refunded.' : ''));
          setTimeout(function(){ location.reload(); }, 1400);
        })
        .catch(function(err){
          unrefundBtn.disabled = false;
          toast(err.message, true);
        });
      return;
    }

    var handedBtn = event.target.closest('.qhanded');
    if (handedBtn) {
      if (!confirm('Mark "' + handedBtn.getAttribute('data-what') + '" handed over? It comes off the ship queue.')) return;

      handedBtn.disabled = true;
      post('/dashboard/api/quote/handed-over', { id: handedBtn.getAttribute('data-id') })
        .then(function(){
          handedBtn.closest('tr').classList.add('shipped');
          toast('Marked handed over.');
          setTimeout(function(){ location.reload(); }, 900);
        })
        .catch(function(err){
          handedBtn.disabled = false;
          toast(err.message, true);
        });
      return;
    }

    var voidBtn = event.target.closest('.qvoid');
    if (!voidBtn) return;
    if (!confirm('Void this quote? The link stops working immediately.')) return;

    voidBtn.disabled = true;
    post('/dashboard/api/quote/void', { id: voidBtn.getAttribute('data-id') })
      .then(function(){
        toast('Quote voided.');
        setTimeout(function(){ location.reload(); }, 900);
      })
      .catch(function(err){
        voidBtn.disabled = false;
        toast(err.message, true);
      });
  });

  /* ---- status filter on the all-orders table ---- */

  // 'active' and 'refunded' span more than one bucket, so each filter is a
  // predicate rather than a bucket string match.
  var MATCH = {
    all:       function(){ return true; },
    active:    function(b){ return b !== 'cancelled' && b !== 'refunded'; },
    refunded:  function(b, r){ return r !== 'none'; },
    open:      function(b){ return b === 'open'; },
    shipped:   function(b){ return b === 'shipped'; },
    cancelled: function(b){ return b === 'cancelled'; }
  };

  var filters = document.getElementById('filters');
  if (filters) filters.addEventListener('click', function(event){
    var chip = event.target.closest('[data-filter]');
    if (!chip || chip.disabled) return;
    var test = MATCH[chip.getAttribute('data-filter')] || MATCH.all;
    [].forEach.call(filters.children, function(c){ c.classList.toggle('on', c === chip); });
    [].forEach.call(document.querySelectorAll('#orders tbody tr'), function(row){
      row.hidden = !test(row.getAttribute('data-bucket'), row.getAttribute('data-refund'));
    });
  });

  /* ---- the list behind a packing slip's Previous / Next ---- */

  // Opening an order leaves the slips of every row the same table is showing,
  // in the order it shows them, for the slip page to step through. Rows the
  // status filter hid are left out, so Next stays inside the filter. Cash
  // jobs open an invoice in a new tab rather than a slip and aren't stepped.
  //
  // "Hid" means hidden anywhere above the link, not only on its own row. The
  // build list keeps both of its arrangements on the page and hides one, and
  // stepping has to follow the one on screen.
  function slipToken(link){
    try { return new URL(link.href, location.href).searchParams.get('token') || ''; }
    catch (e) { return ''; }
  }

  function rememberSlipList(event){
    var link = event.target.closest && event.target.closest('a[href^="/packing-slip?"]');
    var section = link && link.closest('section[id]');
    if (!section) return;

    var list = [], seen = {};
    [].forEach.call(section.querySelectorAll('a[href^="/packing-slip?"]'), function(a){
      var t = slipToken(a);
      if (a.closest('[hidden]') || !t || seen[t]) return;
      seen[t] = true;
      list.push({ t: t, n: a.textContent.trim() });
    });

    var heading = section.querySelector('h2');
    var raw = JSON.stringify({
      from: heading ? heading.textContent.trim() : '',
      back: location.pathname + location.search + '#' + section.id,
      at: Date.now(),
      list: list
    });
    // Both: this tab's copy, and one a slip opened in a new tab can find.
    try { sessionStorage.setItem(${JSON.stringify(SLIP_LIST_KEY)}, raw); } catch (e) {}
    try { localStorage.setItem(${JSON.stringify(SLIP_LIST_KEY)}, raw); } catch (e) {}
  }

  document.addEventListener('click', rememberSlipList);
  // A middle-click opens a new tab without firing 'click'.
  document.addEventListener('auxclick', rememberSlipList);
})();
`;

/* ------------------------------------------------------------------ styles */

export const DASHBOARD_STYLES = `
:root{
  --ink:#0F0F0F; --ink-2:#1F1E1C; --ink-3:#3A3833;
  --paper:#fff; --bg:#EFEDE7; --stone:#D9D5CB;
  --soft:#6B6358; --line:rgba(15,15,15,.10); --line-2:rgba(15,15,15,.16);
  --good:#2F5D3A; --good-bg:#E5EDE4;
  --warn:#7A5C14; --warn-bg:#F5EDD8;
  --bad:#8A2B24;  --bad-bg:#F5E3E1;
  --display:'Oswald','Arial Narrow',Haettenschweiler,sans-serif;
  --body:'Segoe UI',system-ui,-apple-system,'Helvetica Neue',sans-serif;
  --rail:236px;
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font-family:var(--body);
  font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased}
h1,h2{font-family:var(--display);text-transform:uppercase;margin:0;font-weight:600}
a{color:inherit}
.num{text-align:right;font-variant-numeric:tabular-nums}
.strong{font-weight:700}
.soft{color:var(--soft)}
.block{display:block}
.nowrap{white-space:nowrap}
.mono{font-family:ui-monospace,'Cascadia Mono','Consolas',monospace;font-size:12.5px;font-weight:600}
.spacer{flex:1}

/* ---------------------------------------------------------------- shell */
.shell{display:flex;min-height:100vh}
.rail{width:var(--rail);flex:0 0 var(--rail);background:var(--ink);color:#EBE8E1;
  display:flex;flex-direction:column;position:sticky;top:0;height:100vh}
.railtop{padding:22px 20px 18px;border-bottom:1px solid rgba(235,232,225,.14)}
.railtop img{max-height:40px;width:auto;display:block;filter:invert(1) brightness(1.6)}
.railname{font-family:var(--display);text-transform:uppercase;letter-spacing:.14em;
  font-size:13px;line-height:1.25;margin:12px 0 0}
.railnav{display:flex;flex-direction:column;padding:14px 10px;gap:2px}
.railnav a{display:flex;align-items:center;gap:8px;padding:9px 12px;border-radius:2px;
  font-family:var(--display);text-transform:uppercase;letter-spacing:.13em;font-size:11.5px;
  color:rgba(235,232,225,.72);text-decoration:none}
.railnav a:hover{background:var(--ink-2);color:#fff}
.railnav a.on{background:var(--ink-2);color:#fff;box-shadow:inset 2px 0 0 #EBE8E1}
.railbadge{margin-left:auto;background:#EBE8E1;color:var(--ink);border-radius:9px;
  padding:1px 7px;font-size:10.5px;letter-spacing:.04em;font-weight:700}
.railfoot{margin-top:auto;padding:16px 22px 20px;display:flex;flex-direction:column;gap:9px;
  border-top:1px solid rgba(235,232,225,.14);font-size:12px}
.railfoot a{color:rgba(235,232,225,.6);text-decoration:none}
.railfoot a:hover{color:#fff}

.main{flex:1;min-width:0}
.topbar{position:sticky;top:0;z-index:5;background:rgba(239,237,231,.94);
  backdrop-filter:blur(8px);border-bottom:1px solid var(--line-2);
  padding:16px 28px;display:flex;align-items:center;justify-content:space-between;gap:20px;flex-wrap:wrap}
.topbar h1{font-size:22px;letter-spacing:.1em}
.sub{margin:3px 0 0;font-size:12px;color:var(--soft)}
.topright{display:flex;align-items:center;gap:12px;min-width:0}
/* overflow-x:auto, not hidden — hidden still clips the rounded corners the same
   way, but on a phone it also swallowed the last chips with no way to reach
   them. Scrolling keeps every filter available at any width.
 *
 * min-width:0 is what makes that scrolling actually happen. A flex item won't
 * shrink below its content by default, so the strip stayed 340px wide on a
 * 375px phone, shouldered Refresh off the edge, and the whole page scrolled
 * sideways rather than the strip. */
.chips{display:flex;gap:0;border:1px solid var(--line-2);border-radius:2px;
  overflow-x:auto;overscroll-behavior-x:contain;background:var(--paper);min-width:0}
.chip{font-family:var(--display);text-transform:uppercase;letter-spacing:.11em;font-size:10.5px;
  padding:8px 13px;color:var(--soft);text-decoration:none;background:none;border:0;cursor:pointer;
  border-right:1px solid var(--line);flex:0 0 auto;white-space:nowrap}
.chip:last-child{border-right:0}
.chip:hover{background:var(--bg);color:var(--ink)}
.chip.on{background:var(--ink);color:#EBE8E1}
.pad{padding:22px 28px 60px;max-width:1400px}

.btn{font-family:var(--display);text-transform:uppercase;letter-spacing:.14em;font-size:10.5px;
  padding:9px 16px;border:1.5px solid var(--ink);background:var(--ink);color:#EBE8E1;
  cursor:pointer;border-radius:2px;text-decoration:none;display:inline-block;white-space:nowrap}
.btn:hover{background:var(--ink-3);border-color:var(--ink-3)}
.btn:disabled{opacity:.35;cursor:not-allowed}
.btn.ghost{background:var(--paper);color:var(--ink)}
.btn.ghost:hover{background:var(--stone)}
.btn.tiny{padding:6px 11px;font-size:9.5px;letter-spacing:.1em}

.banner{margin:0 0 18px;padding:11px 14px;background:var(--warn-bg);color:var(--warn);
  border-left:3px solid var(--warn);font-size:13px;border-radius:2px}

/* ------------------------------------------------------------------ kpis */
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(172px,1fr));gap:14px;margin-bottom:18px}
/* All five across on a desktop. Left to auto-fit they wrap 4 + 1, and the
   orphaned lifetime tile reads like something failed to load. */
@media (min-width:1150px){ .kpis{grid-template-columns:repeat(5,minmax(0,1fr))} }
.kpi{background:var(--paper);border:1px solid var(--line);border-radius:3px;padding:16px 18px 14px}
.kpi.accent{background:var(--ink);color:#EBE8E1;border-color:var(--ink)}
.kpilabel{font-family:var(--display);text-transform:uppercase;letter-spacing:.17em;
  font-size:10px;color:var(--soft);margin:0}
.kpi.accent .kpilabel{color:rgba(235,232,225,.62)}
.kpivalue{font-family:var(--display);font-size:33px;font-weight:600;line-height:1.05;
  margin:9px 0 6px;font-variant-numeric:tabular-nums}
.kpinote{margin:0;font-size:11.5px;color:var(--soft);display:flex;align-items:center;gap:7px}
.kpi.accent .kpinote{color:rgba(235,232,225,.62)}
.kpinote.flag{color:var(--warn);font-weight:600}
.delta{font-size:10.5px;font-weight:700;padding:2px 6px;border-radius:2px;letter-spacing:.03em}
.delta.up{background:var(--good-bg);color:var(--good)}
.delta.down{background:var(--bad-bg);color:var(--bad)}
.delta.flat{background:var(--stone);color:var(--soft)}

/* ----------------------------------------------------------------- cards */
.card{background:var(--paper);border:1px solid var(--line);border-radius:3px;
  padding:16px 18px 18px;margin-bottom:18px}
.cardhead{display:flex;align-items:baseline;justify-content:space-between;gap:14px;
  padding-bottom:11px;margin-bottom:14px;border-bottom:1px solid var(--line)}
.cardhead h2{font-size:13px;letter-spacing:.2em}
.cardnote{font-size:11.5px;color:var(--soft)}
.empty{margin:0;padding:14px 0 6px;color:var(--soft);font-style:italic}
.hint{margin:0 0 14px;font-size:12.5px;color:var(--soft);max-width:78ch}
.split{display:grid;grid-template-columns:minmax(0,1.85fr) minmax(0,1fr);gap:18px;align-items:start}
.split .card{margin-bottom:18px}

/* ----------------------------------------------------------------- chart */
.chart svg{width:100%;height:240px;display:block;overflow:visible}
.grid{stroke:rgba(15,15,15,.10);stroke-width:1}
.grid.strong{stroke:rgba(15,15,15,.30)}
.axis,.mon{font-family:var(--body);font-size:10.5px;fill:var(--soft)}
.mon{font-family:var(--display);letter-spacing:.08em;text-transform:uppercase;font-size:10px}
.bar{fill:var(--ink-3)}
.bar.current{fill:var(--ink)}
.bargroup:hover .bar{fill:var(--soft)}

/* --------------------------------------------------------------- tables */
.scroll{overflow-x:auto}
table.grid,table.mini{width:100%;border-collapse:collapse}
table.grid th,table.grid td{text-align:left;padding:9px 11px;border-bottom:1px solid var(--line);
  vertical-align:top}
table.grid thead th{font-family:var(--display);text-transform:uppercase;letter-spacing:.15em;
  font-size:9.5px;color:var(--soft);border-bottom:1px solid var(--line-2);white-space:nowrap;
  padding-top:0;position:sticky;top:0;background:var(--paper)}
table.grid tbody tr:hover{background:#FAF9F6}
table.grid tbody tr.shipped{opacity:.45}
table.grid a.mono{text-decoration:none;border-bottom:1px solid var(--line-2)}
table.grid a.mono:hover{border-bottom-color:var(--ink)}
.items{font-size:12.5px;line-height:1.5;min-width:11rem}
.pick{width:30px;padding-right:0}
.pick input{width:15px;height:15px;accent-color:#0F0F0F;cursor:pointer}
.due{display:inline-block;margin-left:6px;font-size:10px;font-weight:700;color:var(--soft);
  background:var(--stone);border-radius:2px;padding:1px 5px}
.due.soon{background:var(--warn-bg);color:var(--warn)}
.due.hot{background:var(--bad-bg);color:var(--bad)}

table.mini td{padding:6px 8px;border-bottom:1px solid var(--line);font-size:13px}
table.mini tr:last-child td{border-bottom:0}
.pname{min-width:0}
.pname>span:first-child{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:15rem}
.track{display:block;height:3px;background:var(--stone);margin-top:5px;border-radius:2px}
.track .fill{display:block;height:3px;background:var(--ink-3);border-radius:2px}

.pill{display:inline-block;font-family:var(--display);text-transform:uppercase;
  letter-spacing:.11em;font-size:9.5px;font-weight:600;padding:3px 8px;border-radius:2px;white-space:nowrap}
.pill.good{background:var(--good-bg);color:var(--good)}
.pill.done{background:var(--stone);color:var(--ink-3)}
.pill.warn{background:var(--warn-bg);color:var(--warn)}
.pill.bad{background:var(--bad-bg);color:var(--bad)}
/* Outlined, not filled — it sits beside a status pill and must not outshout it. */
.pill.refund{margin-left:5px;background:none;color:var(--bad);
  box-shadow:inset 0 0 0 1px currentColor}
.pill.exempt{margin-left:6px;background:none;color:var(--soft);
  box-shadow:inset 0 0 0 1px var(--line-2)}
/* Filled, unlike the exempt pill — how the money arrives changes what you do
   with the row, so it's worth seeing from across the table. */
.pill.cash{margin-left:6px;background:rgba(15,15,15,.09);color:var(--ink)}

/* ---------------------------------------------------------------- quotes */
.qform{border:1px solid var(--line);border-radius:3px;padding:16px 16px 14px;
  margin-bottom:18px;background:#FBFAF7}
.qgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px}
/* display:grid outranks the browser's own [hidden] rule, so a field block
   hidden from script stayed on screen — the exemption fields have always shown
   whether or not the box was ticked. Both these blocks toggle on hidden. */
.qgrid[hidden]{display:none}
.qfield{display:flex;flex-direction:column;gap:5px;min-width:0}
.qfield>span{font-family:var(--display);text-transform:uppercase;letter-spacing:.15em;
  font-size:9.5px;color:var(--soft)}
.qfield>span em{font-style:normal;text-transform:none;letter-spacing:.02em;opacity:.7}
.qfield input,.qfield select,.qfield textarea{font:inherit;font-size:13px;padding:8px 10px;
  border:1px solid var(--line-2);border-radius:2px;background:var(--paper);color:var(--ink);
  width:100%;min-width:0}
.qfield textarea{resize:vertical;line-height:1.5}
.qfield input:focus,.qfield select:focus,.qfield textarea:focus,
.qline input:focus{outline:2px solid var(--ink);outline-offset:-1px}
.qwide{grid-column:1/-1}
.qnarrow{max-width:200px}
.qnotes{margin-top:12px}

.qlines{margin-top:16px}
.qlinehead,.qline{display:grid;grid-template-columns:minmax(0,1fr) 76px 116px 30px;gap:8px;
  align-items:center}
.qlinehead{font-family:var(--display);text-transform:uppercase;letter-spacing:.15em;
  font-size:9.5px;color:var(--soft);margin-bottom:6px}
.qlinehead .num{text-align:right}
.qline{margin-bottom:7px}
.qline input{font:inherit;font-size:13px;padding:8px 10px;border:1px solid var(--line-2);
  border-radius:2px;background:var(--paper);color:var(--ink);width:100%;min-width:0}
.qline input.num{text-align:right;font-variant-numeric:tabular-nums}
.qdrop{border:0;background:none;color:var(--soft);font-size:19px;line-height:1;cursor:pointer;
  padding:4px 6px;border-radius:2px}
.qdrop:hover{background:var(--bad-bg);color:var(--bad)}

.qpay{margin-top:16px;padding-top:14px;border-top:1px solid var(--line)}
.qpaylabel{display:block;font-family:var(--display);text-transform:uppercase;
  letter-spacing:.15em;font-size:9.5px;color:var(--soft);margin-bottom:8px}
.qpayopts{display:flex;flex-wrap:wrap;gap:8px 22px}
.qradio{display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-size:12.5px}
.qradio input{width:15px;height:15px;accent-color:#0F0F0F;cursor:pointer;flex:0 0 auto}
.qcashfields{margin-top:12px}
.qcashhint{margin:8px 0 0}

.qexempt{margin-top:18px;padding-top:14px;border-top:1px solid var(--line)}
.qcheck{display:inline-flex;align-items:center;gap:8px;cursor:pointer;
  font-family:var(--display);text-transform:uppercase;letter-spacing:.13em;font-size:10.5px}
.qcheck input{width:15px;height:15px;accent-color:#0F0F0F;cursor:pointer}
.qexempthint{margin:8px 0 0}
.qexemptfields{margin-top:12px}

.qlink{display:flex;gap:8px;margin-top:8px;align-items:center}
.qlink .btn{text-decoration:none}
.qlink input{font-family:ui-monospace,'Cascadia Mono',Consolas,monospace;font-size:12px;
  padding:8px 10px;border:1px solid var(--line-2);border-radius:2px;flex:1;min-width:0;
  background:var(--paper);color:var(--ink)}
.qactions{white-space:nowrap}
.qactions .btn{margin-right:5px;text-decoration:none}
.qtable{margin-top:4px}
@media (max-width:640px){
  .qlinehead{display:none}
  .qline{grid-template-columns:minmax(0,1fr) 64px 96px 28px;gap:6px}
}

.filters{display:flex;gap:0;margin-bottom:12px;border:1px solid var(--line-2);
  border-radius:2px;overflow-x:auto;overscroll-behavior-x:contain;
  width:max-content;max-width:100%;background:var(--paper)}
.filters .chip{display:inline-flex;align-items:center;gap:6px}
.filters .chip:disabled{opacity:.4;cursor:default}
.filters .chip:disabled:hover{background:none;color:var(--soft)}
.chipnum{font-variant-numeric:tabular-nums;font-size:9.5px;padding:1px 5px;border-radius:8px;
  background:rgba(15,15,15,.09);color:var(--soft);letter-spacing:.02em}
.chip.on .chipnum{background:rgba(235,232,225,.22);color:#EBE8E1}

/* -------------------------------------------------------------- shipping */
.bulkbar{display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin-bottom:12px;
  padding:11px 13px;background:var(--bg);border:1px solid var(--line);border-radius:2px}
.allbox{display:flex;align-items:center;gap:7px;font-size:12.5px;cursor:pointer;white-space:nowrap}
.allbox input{width:15px;height:15px;accent-color:#0F0F0F;cursor:pointer}
.selcount{font-size:11.5px;color:var(--soft);font-variant-numeric:tabular-nums}
.shipcell{min-width:13rem}
.btn.label{width:100%;margin-bottom:6px;white-space:nowrap}
.notify{display:flex;align-items:center;gap:5px;margin-top:6px;font-size:11px;color:var(--soft);cursor:pointer}
.notify input{margin:0}
.btn.handbtn,.shipcell .btn.handundo{width:100%;margin-top:6px;white-space:nowrap}
table.grid tbody tr.handed td{opacity:.45}
table.grid tbody tr.handed td.shipcell{opacity:1}
table.grid tbody tr.handed .shipcell > :not(.handundo){display:none}
td > .btn.handundo{margin-left:6px;vertical-align:middle}
.shipform{display:flex;gap:6px}
.shipform input{flex:1;min-width:8rem;font-family:ui-monospace,'Consolas',monospace;font-size:12px;
  padding:6px 8px;border:1px solid var(--line-2);border-radius:2px;background:var(--paper);color:var(--ink)}
.shipform input:focus{outline:2px solid var(--ink);outline-offset:-1px;border-color:var(--ink)}

#pastebox{width:100%;font-family:ui-monospace,'Consolas',monospace;font-size:12.5px;
  padding:11px 12px;border:1px solid var(--line-2);border-radius:2px;resize:vertical;
  background:var(--paper);color:var(--ink);line-height:1.6}
#pastebox:focus{outline:2px solid var(--ink);outline-offset:-1px}
.panelfoot{display:flex;align-items:center;gap:14px;margin-top:12px}
#pasteresult p{margin:12px 0 0;font-size:12.5px;padding:9px 12px;border-radius:2px}
#pasteresult .ok{background:var(--good-bg);color:var(--good)}
#pasteresult .err{background:var(--bad-bg);color:var(--bad)}

/* ---------------------------------------------------------------- toast */
.toast{position:fixed;left:50%;bottom:26px;transform:translate(-50%,140%);
  background:var(--ink);color:#EBE8E1;padding:12px 20px;border-radius:3px;font-size:13px;
  box-shadow:0 10px 30px rgba(15,15,15,.28);transition:transform .22s ease;z-index:50;
  max-width:min(90vw,44rem);text-align:center}
.toast.show{transform:translate(-50%,0)}
.toast.bad{background:var(--bad)}

.notice{max-width:36rem;margin:12vh auto;background:var(--paper);border:1px solid var(--line);
  padding:32px 34px;border-radius:3px}
.notice h1{font-size:19px;letter-spacing:.1em;margin-bottom:10px}
.notice p{color:var(--soft);margin:0}
code{font-family:ui-monospace,'Consolas',monospace;background:rgba(15,15,15,.06);
  padding:1px 5px;border-radius:2px}

@media (max-width:1080px){
  .split{grid-template-columns:1fr}
}
/* Phone: the queue stops being a table. Nine columns will not fit 375px, and
   swiping sideways to find out whose order you're looking at is no way to work
   the bench. Each order becomes a card read top to bottom, in the order the
   questions get asked: who is it, when is it owed, what's in it. */
@media screen and (max-width:700px){
  #queue .scroll{overflow-x:visible}
  #queue table.grid,#queue table.grid tbody{display:block}
  #queue table.grid thead{display:none}
  #queue table.grid tr{display:flex;flex-wrap:wrap;gap:3px 14px;position:relative;
    padding:12px 13px 13px 38px;margin-bottom:10px;
    border:1px solid var(--line);border-radius:2px}
  #queue table.grid tr:hover{background:none}
  #queue table.grid td{flex:0 0 100%;display:block;border:0;padding:0;
    text-align:left;white-space:normal;min-width:0}
  #queue table.grid td[data-label]::before{content:attr(data-label) " ";
    font-family:var(--display);font-size:10px;letter-spacing:.14em;
    text-transform:uppercase;color:var(--soft)}
  #queue table.grid td.pick{position:absolute;left:12px;top:14px;flex:none;width:auto}
  #queue table.grid td.c-order{order:1;font-size:14.5px}
  #queue table.grid td.c-cust{order:2;font-weight:600}
  #queue table.grid td.c-cust .block{display:inline;font-weight:400}
  #queue table.grid td.c-cust .block::before{content:" · "}
  /* Two dates ride one line, weight and total the next. Three on a line looked
     tidy until a four-figure crew order pushed the total onto its own row. */
  #queue table.grid td.c-due{order:3;flex:0 0 auto}
  #queue table.grid td.c-placed{order:4;flex:0 0 auto}
  #queue table.grid td.c-items{order:5;margin-top:3px}
  #queue table.grid td.c-weight{order:6;flex:0 0 auto;margin-top:3px}
  #queue table.grid td.c-total{order:7;flex:0 0 auto;margin-top:3px}
  #queue table.grid td.c-placed,
  #queue table.grid td.c-weight,
  #queue table.grid td.c-total{font-size:11.5px}
  #queue table.grid td.shipcell{order:8;margin-top:9px;min-width:0}
}
@media (max-width:860px){
  .rail{position:static;height:auto;width:100%;flex:none}
  .shell{flex-direction:column}
  .railtop{display:flex;align-items:center;gap:14px;padding:14px 18px}
  .railname{margin:0}
  .railnav{flex-direction:row;overflow-x:auto;padding:8px}
  .railfoot{flex-direction:row;gap:18px;padding:12px 18px}
  .pad,.topbar{padding-left:16px;padding-right:16px}
  .topbar{position:static}
}
`;
