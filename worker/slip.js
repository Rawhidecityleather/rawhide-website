/**
 * Order packing slip — the sheet that goes in the box and doubles as the build
 * sheet on the bench.
 */

import { esc, money, shortDate, shipBy, daysUntil } from './lib.js';
import { isShipped } from './snipcart.js';

const SHOP_EMAIL = 'rawhidecityleather@gmail.com';
const SHOP_SITE = 'rawhidecityleather.com';

/**
 * `quote` is the custom-build quote this order came from, when it came from
 * one. It's what carries the tax-exemption paperwork — Snipcart only records
 * that no tax was charged, not why, and "why" is the part worth keeping.
 */
export function renderSlip(order, { quote = null } = {}) {
  const ship = order.shippingAddress || order.billingAddress || {};
  const items = order.items || [];

  return `<div class="wrap slip">
    <div class="toolbar">
      <button type="button" onclick="window.print()">Print</button>
      <a class="back" id="slip-back" href="/dashboard">&larr; Dashboard</a>
      ${renderStepper(order)}
    </div>

    <header class="head">
      <div class="brand">
        <img src="/assets/img/logo.png" alt="Rawhide City Leather" onerror="this.remove()">
        <p class="tagline">We do not cut corners. We cut leather.</p>
      </div>
      <div class="meta">
        <h1>Packing Slip</h1>
        <dl>
          <dt>Order</dt><dd class="strong">${esc(order.invoiceNumber || order.token)}</dd>
          <dt>Placed</dt><dd>${esc(shortDate(order.creationDate))}</dd>
          <dt>Status</dt><dd>${esc(order.status || '')}</dd>
        </dl>
      </div>
    </header>

    <section class="addresses">
      <div>
        <h2>Ship to</h2>
        ${renderAddress(ship)}
        ${order.email ? `<p class="soft">${esc(order.email)}</p>` : ''}
      </div>
      <div>
        <h2>From</h2>
        <p class="addr"><span class="strong">Rawhide City Leather</span><br>Lakeland, FL<br>${esc(SHOP_SITE)}<br>${esc(SHOP_EMAIL)}</p>
        ${order.trackingNumber ? `<p class="soft">Tracking ${esc(order.trackingNumber)}</p>` : ''}
      </div>
    </section>

    <section class="items">
      <h2>Build sheet</h2>
      ${items.map((item) => renderItem(item, {
        orderDate: order.creationDate,
        shipped: isShipped(order),
      })).join('')}
    </section>

    ${renderTotals(order, quote)}
    ${renderNotes(order)}

    <footer class="foot">
      <span>Hand-cut and stamped in Lakeland, Florida.</span>
      <span>Questions: ${esc(SHOP_EMAIL)}</span>
    </footer>
  </div>`;
}

/**
 * Where the dashboard leaves the list an order was opened from. Shared with
 * dashboard.js so the two ends can't drift apart.
 */
export const SLIP_LIST_KEY = 'rawhide:slip-list';

/**
 * Previous / next order, for working down a list without going back to the
 * dashboard between every slip.
 *
 * Which list is whatever the shop clicked the order from — the ship queue,
 * all orders under the filter that was on, or the quotes. The dashboard writes
 * the rows it was showing into browser storage on the way here and
 * SLIP_SCRIPT reads them back, so stepping costs no extra Snipcart calls.
 *
 * Rendered empty and hidden. A slip opened from anywhere else — a bookmark, a
 * phone notification — has no list behind it and simply shows no buttons. It
 * sits in the toolbar, so it never prints.
 */
function renderStepper(order) {
  return `<nav class="stepper" id="stepper" data-token="${esc(order.token || '')}"
        aria-label="Step through orders" hidden></nav>`;
}

/**
 * Fills in the stepper from what the dashboard stored. sessionStorage first —
 * it belongs to this tab, so two tabs working two lists don't cross. A slip
 * opened in a new tab starts with an empty one, so it falls back to the copy
 * in localStorage while that is fresh, and adopts it for the rest of the tab.
 */
export const SLIP_SCRIPT = `
(function(){
  var nav = document.getElementById('stepper');
  if (!nav) return;
  var KEY = ${JSON.stringify(SLIP_LIST_KEY)};
  var FRESH_MS = 12 * 60 * 60 * 1000;
  var here = nav.getAttribute('data-token');

  function store(name){ try { return window[name]; } catch (e) { return null; } }
  function load(s){
    if (!s) return null;
    try {
      var d = JSON.parse(s.getItem(KEY) || 'null');
      return d && Array.isArray(d.list) ? d : null;
    } catch (e) { return null; }
  }
  function find(d){
    if (!d) return -1;
    for (var i = 0; i < d.list.length; i++) if (d.list[i] && d.list[i].t === here) return i;
    return -1;
  }

  var data = load(store('sessionStorage'));
  var at = find(data);
  if (at < 0) {
    data = load(store('localStorage'));
    at = data && Date.now() - (Number(data.at) || 0) < FRESH_MS ? find(data) : -1;
    if (at >= 0) try { store('sessionStorage').setItem(KEY, JSON.stringify(data)); } catch (e) {}
  }
  if (at < 0 || data.list.length < 2) return;

  function slipUrl(entry){ return '/packing-slip?token=' + encodeURIComponent(entry.t); }

  function step(entry, label, rel){
    var el;
    if (entry) {
      el = document.createElement('a');
      el.href = slipUrl(entry);
      el.rel = rel;
      el.title = (rel === 'prev' ? 'Previous: ' : 'Next: ') + (entry.n || 'order') +
        (rel === 'prev' ? ' (left arrow key)' : ' (right arrow key)');
    } else {
      // Nothing that way. A span, not a link with no href, so it can't be
      // tabbed to or clicked — it only holds the button's place.
      el = document.createElement('span');
      el.setAttribute('aria-disabled', 'true');
    }
    el.className = 'step';
    el.textContent = label;
    return el;
  }

  var prev = data.list[at - 1], next = data.list[at + 1];
  var pos = document.createElement('span');
  pos.className = 'step-pos';
  pos.textContent = (at + 1) + ' of ' + data.list.length;
  if (data.from) pos.title = 'In ' + data.from;

  nav.appendChild(step(prev, '\\u2039 Previous', 'prev'));
  nav.appendChild(pos);
  nav.appendChild(step(next, 'Next \\u203A', 'next'));
  nav.hidden = false;

  // Back to the same list, range and spot on the dashboard it came from.
  var back = document.getElementById('slip-back');
  if (back && typeof data.back === 'string' && data.back.indexOf('/dashboard') === 0) back.href = data.back;

  document.addEventListener('keydown', function(event){
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented) return;
    var t = event.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    var to = event.key === 'ArrowLeft' ? prev : event.key === 'ArrowRight' ? next : null;
    if (to) location.href = slipUrl(to);
  });
})();
`;

/**
 * Fields that get cut, stamped or painted into the leather — get these wrong
 * and the piece is scrap, so they print in a callout instead of the spec grid.
 * Deliberately narrow: must catch "Text on belt" and "Stamped text" without
 * catching "Text color", "Text outline color" or "Text paint color".
 * "Personalization" is Etsy's name for the box a buyer types their text into;
 * no website product has a field called that. See worker/etsy.js.
 */
const CRITICAL_FIELD = /stamp|artwork|^message$|^notes$|^patch details$|^text on |^personali[sz]ation$/i;

/**
 * Shorter labels for the callout only. The field names customers pick at
 * checkout are untouched — this is purely what prints, so a long label
 * doesn't wrap to two lines beside its value.
 */
const CALLOUT_LABELS = { 'text / symbols to be stamped': 'Stamp text' };

export function calloutLabel(name) {
  const key = String(name || '').trim().toLowerCase();
  return CALLOUT_LABELS[key] || name || '';
}

/**
 * What the customer actually filled in on one line item, split the way it is
 * read at the bench: `critical` is what gets cut into the leather, `specs` is
 * everything else. Shared with the dashboard's build list (worker/build-list.js)
 * so a field is never a callout on the slip and small print on the list.
 */
export function itemFields(item) {
  const fields = (Array.isArray(item?.customFields) ? item.customFields : [])
    .filter((f) => f && String(f.value || '').trim());
  return {
    critical: fields.filter((f) => CRITICAL_FIELD.test(f.name || '')),
    specs: fields.filter((f) => !CRITICAL_FIELD.test(f.name || '')),
  };
}

/**
 * Artwork fields carry a /logo/… link to the file the customer uploaded. On
 * screen it's one click to the art; on paper it still reads as a URL.
 *
 * Runs on already-escaped text, so nothing a customer types can open a tag —
 * the match can only ever be the plain URL characters left after escaping.
 */
export function linkify(escaped) {
  return escaped.replace(/https?:\/\/[^\s<"']+/g, (url) => `<a href="${url}">${url}</a>`);
}

function renderItem(item, { orderDate, shipped } = {}) {
  const { critical, specs } = itemFields(item);

  const callout = critical.map((f) => `<div class="callout-row">
      <span class="callout-label">${esc(calloutLabel(f.name))}</span>
      <span class="callout-value">${linkify(esc(String(f.value).trim())).replace(/\n/g, '<br>')}</span>
    </div>`).join('');

  const opts = specs.map((f) => {
    // Only genuinely long values get a full-width row. Matching on the field
    // name instead would hand a whole line to "Text paint color: White".
    const value = String(f.value).trim();
    const wide = value.length > 40 || value.includes('\n');
    return `<div class="opt${wide ? ' wide' : ''}">
      <dt>${esc(f.name || '')}</dt>
      <dd>${linkify(esc(value)).replace(/\n/g, '<br>')}</dd>
    </div>`;
  }).join('');

  return `<article class="item">
    <div class="item-head">
      <span class="qty">${esc(String(item.quantity ?? 1))}&times;</span>
      <span class="item-name">${esc(item.name || '')}</span>
      <span class="item-price">${esc(money(item.totalPrice ?? item.price, null))}</span>
    </div>
    ${opts ? `<dl class="opts">${opts}</dl>` : ''}
    ${callout ? `<div class="callout">${callout}</div>` : ''}
    ${!opts && !callout ? '<p class="soft no-opts">No options selected.</p>' : ''}
    ${renderDue(item, orderDate, shipped)}
  </article>`;
}

/**
 * When this piece has to be out the door. Per item, not per order: a radio
 * strap bought alongside a helmet band is owed six weeks out while the band is
 * owed three, and the bench needs to see both dates on the same sheet.
 */
function renderDue(item, orderDate, shipped) {
  const by = shipBy(item, orderDate);
  if (!by) return '';

  const left = daysUntil(by.due);
  const countdown = shipped || left === null ? ''
    : left > 1 ? `${left} days left`
    : left === 1 ? '1 day left'
    : left === 0 ? 'due today'
    : `${Math.abs(left)} day${left === -1 ? '' : 's'} late`;

  return `<div class="due${countdown && left < 0 ? ' late' : ''}">
    <span class="due-label">Ship by</span>
    <span class="due-date">${esc(shortDate(by.due))}</span>
    ${countdown ? `<span class="due-left">${esc(countdown)}</span>` : ''}
    <span class="due-lead soft">${esc(by.promise)} from order</span>
  </div>`;
}

function renderAddress(a) {
  const lines = [
    a.fullName || a.name,
    a.company,
    a.address1,
    a.address2,
    [a.city, a.province, a.postalCode].filter(Boolean).join(', '),
    a.country && a.country.toUpperCase() !== 'US' ? a.country : null,
    a.phone,
  ].filter(Boolean);

  if (!lines.length) return '<p class="addr soft">No shipping address on file.</p>';
  return `<p class="addr"><span class="strong">${esc(lines[0])}</span>${
    lines.slice(1).map((l) => '<br>' + esc(l)).join('')
  }</p>`;
}

function renderTotals(order, quote) {
  const cur = order.currency;

  // Field names verified against a live order (itemsTotal 200, savedAmount 40,
  // grandTotal 160). Two traps: Snipcart's `subtotal` is already discounted, so
  // using it hides the sale entirely; and discount rows carry `amountSaved`,
  // not `amount`.
  const items = order.itemsTotal ?? order.baseTotal ?? order.subtotal;
  const discount = order.savedAmount ?? order.totalDiscountAmount ??
    (order.discounts || []).reduce((sum, d) => sum + (d.amountSaved || 0), 0);
  const shipping = order.shippingFees ?? order.shippingInformation?.fees;
  const tax = order.taxesTotal ??
    (order.taxes || []).reduce((sum, t) => sum + (t.amount || 0), 0);

  const rows = [];
  if (typeof items === 'number') rows.push(['Subtotal', money(items, cur)]);
  if (discount) rows.push(['Discount', '-' + money(Math.abs(discount), cur)]);
  if (typeof shipping === 'number') rows.push(['Shipping', shipping ? money(shipping, cur) : 'Free']);
  // A zero tax row is normally noise, but on an exempt order it's the point —
  // print it so the slip says no tax was charged rather than staying silent.
  if (tax) rows.push(['Tax', money(tax, cur)]);
  else if (quote?.taxExempt) rows.push(['Tax', 'Exempt']);

  const total = order.grandTotal ?? order.total ?? order.finalGrandTotal ?? 0;

  return `<section class="totals">
    <table>
      ${rows.map(([label, v]) => `<tr><th>${label}</th><td>${esc(v)}</td></tr>`).join('')}
      <tr class="grand"><th>Total</th><td>${esc(money(total, cur))}</td></tr>
    </table>
    ${renderExemption(quote)}
  </section>`;
}

/**
 * The exemption on the face of the slip. This is the copy that goes in the box
 * and in the shop's file, so it names the entity and the certificate rather
 * than just asserting the order was exempt.
 */
function renderExemption(quote) {
  if (!quote?.taxExempt || !quote.exemption) return '';
  const { entity, certNumber, expires } = quote.exemption;

  return `<div class="exempt">
    <p class="exempt-head">Sales tax exempt</p>
    <p>${esc(entity)}<br>Certificate ${esc(certNumber)}${
      expires ? ` &middot; valid through ${esc(expires)}` : ''
    }</p>
    <p class="soft">Quote ${esc(quote.id)} &middot; certificate on file with the shop.</p>
  </div>`;
}

function renderNotes(order) {
  const orderFields = (order.customFields || []).filter((f) => f && String(f.value || '').trim());
  if (!order.notes && !orderFields.length) return '';

  return `<section class="notes">
    <h2>Order notes</h2>
    ${order.notes ? `<p>${esc(order.notes).replace(/\n/g, '<br>')}</p>` : ''}
    ${orderFields.map((f) =>
      `<p><span class="soft">${esc(f.name || '')}:</span> ${esc(String(f.value).trim())}</p>`
    ).join('')}
  </section>`;
}

export const SLIP_STYLES = `
:root{
  --ink:#0F0F0F; --soft:#6B6358; --line:rgba(15,15,15,.14);
  --line-faint:rgba(15,15,15,.08); --paper:#fff;
  --display:'Oswald','Arial Narrow',Haettenschweiler,sans-serif;
  --body:'Segoe UI',system-ui,-apple-system,sans-serif;
}
*{box-sizing:border-box}
body{margin:0;background:#EBE8E1;color:var(--ink);font-family:var(--body);font-size:13px;line-height:1.45}
.wrap{max-width:7.5in;margin:0 auto;padding:28px 32px;background:var(--paper)}
h1,h2{font-family:var(--display);text-transform:uppercase;letter-spacing:.08em;margin:0}
h1{font-size:20px}
h2{font-size:11px;letter-spacing:.22em;color:var(--soft);margin:0 0 6px;padding-bottom:4px;border-bottom:1px solid var(--line-faint)}
.strong{font-weight:700}
.soft{color:var(--soft)}

.toolbar{margin-bottom:14px;display:flex;align-items:center;gap:16px}
.toolbar button{font-family:var(--display);text-transform:uppercase;letter-spacing:.18em;font-size:11px;
  padding:9px 22px;border:2px solid var(--ink);background:var(--ink);color:#EBE8E1;cursor:pointer;border-radius:2px}
.toolbar .back{font-family:var(--display);text-transform:uppercase;letter-spacing:.14em;font-size:10px;
  color:var(--soft);text-decoration:none}
.toolbar .back:hover{color:var(--ink)}
.toolbar{flex-wrap:wrap;row-gap:10px}

/* Previous / next. Outlined, so Print stays the one solid button. */
.stepper{margin-left:auto;display:flex;align-items:center;gap:10px}
.stepper[hidden]{display:none}
.step{font-family:var(--display);text-transform:uppercase;letter-spacing:.14em;font-size:11px;
  padding:7px 14px;border:2px solid var(--ink);border-radius:2px;color:var(--ink);
  text-decoration:none;white-space:nowrap;line-height:1.2}
a.step:hover{background:var(--ink);color:#EBE8E1}
a.step:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
.step[aria-disabled]{opacity:.3;cursor:default}
.step-pos{font-family:var(--display);text-transform:uppercase;letter-spacing:.14em;
  font-size:10px;color:var(--soft);white-space:nowrap}

.head{display:flex;justify-content:space-between;align-items:flex-start;gap:24px;
  padding-bottom:14px;border-bottom:2px solid var(--ink)}
.brand img{max-height:58px;width:auto;display:block}
.tagline{font-family:'Special Elite','Courier New',monospace;font-size:10px;color:var(--soft);margin:8px 0 0}
.meta{text-align:right;flex:0 0 auto}
.meta dl{display:grid;grid-template-columns:auto auto;gap:1px 10px;margin:8px 0 0;justify-content:end}
.meta dt{font-family:var(--display);font-size:10px;letter-spacing:.16em;text-transform:uppercase;color:var(--soft)}
.meta dd{margin:0;text-align:right}

.addresses{display:grid;grid-template-columns:1fr 1fr;gap:28px;margin:16px 0}
.addr{margin:0;line-height:1.5}

.items{margin-top:4px}
.item{border:1px solid var(--line);border-radius:2px;padding:9px 11px;margin-bottom:7px;page-break-inside:avoid;break-inside:avoid}
.item-head{display:flex;align-items:baseline;gap:9px;margin-bottom:6px;
  padding-bottom:5px;border-bottom:1px dashed var(--line-faint)}
.qty{font-family:var(--display);font-size:15px;font-weight:700}
.item-name{font-family:var(--display);font-size:14px;text-transform:uppercase;letter-spacing:.04em;flex:1}
.item-price{color:var(--soft)}

.opts{display:grid;grid-template-columns:1fr 1fr;gap:2px 22px;margin:0}
.opt{display:flex;gap:7px;align-items:baseline;min-width:0}
.opt.wide{grid-column:1 / -1}
.opt dt{flex:0 0 auto;color:var(--soft);font-size:11px;text-transform:uppercase;letter-spacing:.05em}
.opt dd{margin:0;font-weight:600;min-width:0;overflow-wrap:anywhere}
.no-opts{margin:0;font-style:italic}

.due{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 8px;margin-top:8px;padding-top:6px;
  border-top:1px dashed var(--line-faint);font-size:11px}
/* Each part stays whole. "Aug 14," over "2026" reads as two dates, and a
   countdown split across lines stops being a countdown. */
.due-label,.due-date,.due-left{white-space:nowrap}
.due-label{font-family:var(--display);font-size:9.5px;letter-spacing:.14em;
  text-transform:uppercase;color:var(--soft)}
.due-date{font-weight:700;font-size:12.5px}
.due-left{font-weight:600}
.due-lead{margin-left:auto}
.due.late .due-left{font-weight:700;text-decoration:underline}

/* On a phone the lead-time hint takes its own line instead of squeezing the
   date. Screen only — the printed sheet is 7.5in and never gets this narrow. */
@media screen and (max-width:560px){
  .due-lead{flex-basis:100%;margin-left:0}
}

/* Border + weight carry the emphasis, not colour — these print on B&W lasers. */
.callout{margin-top:8px;border:1.5px solid var(--ink);border-radius:2px;
  padding:7px 10px;background:rgba(15,15,15,.045)}
.callout-row{display:flex;gap:12px;align-items:baseline}
.callout-row + .callout-row{margin-top:5px;padding-top:5px;border-top:1px solid var(--line)}
.callout-label{font-family:var(--display);font-size:9.5px;letter-spacing:.14em;
  text-transform:uppercase;color:var(--soft);flex:0 0 1.1in;line-height:1.6}
.callout-value{font-size:14px;font-weight:700;line-height:1.3;overflow-wrap:anywhere}

/* Column, not row — the exemption block sits under the table and matches its
   right edge, so it reads as part of the money rather than a loose aside. */
.totals{display:flex;flex-direction:column;align-items:flex-end;margin-top:12px}
.totals table{border-collapse:collapse;min-width:2.3in}
.exempt{margin-top:10px;padding:8px 11px;border:1px solid var(--line);
  border-left:3px solid var(--ink);max-width:3.4in;page-break-inside:avoid;break-inside:avoid}
.exempt p{margin:0 0 3px;font-size:11.5px;line-height:1.45}
.exempt p:last-child{margin-bottom:0}
.exempt-head{font-family:var(--display);font-size:9.5px;letter-spacing:.14em;
  text-transform:uppercase}
.totals th{font-weight:400;color:var(--soft);text-align:left;padding:2px 18px 2px 0}
.totals td{text-align:right;padding:2px 0;font-variant-numeric:tabular-nums}
.totals .grand th,.totals .grand td{border-top:1px solid var(--ink);padding-top:5px;font-weight:700;
  font-size:15px;color:var(--ink);font-family:var(--display)}

.notes{margin-top:16px;page-break-inside:avoid;break-inside:avoid}
.notes p{margin:0 0 4px}

.foot{display:flex;justify-content:space-between;gap:16px;margin-top:22px;padding-top:8px;
  border-top:1px solid var(--line-faint);font-size:10px;color:var(--soft)}

.notice{padding:36px 0}
.notice p{color:var(--soft)}
code{font-family:'Courier New',monospace;background:rgba(15,15,15,.06);padding:1px 5px;border-radius:2px}

@media print{
  @page{size:letter;margin:.45in}
  body{background:#fff;font-size:11.5px}
  .wrap{max-width:none;margin:0;padding:0}
  .toolbar{display:none}
  .item{border-color:rgba(0,0,0,.25)}
}
`;
