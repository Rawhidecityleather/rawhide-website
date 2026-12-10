/**
 * Etsy orders, read into the dashboard beside the website's own.
 *
 * Etsy calls an order a "receipt" and a line on it a "transaction". Each one
 * is reshaped here into the same record Snipcart hands over, so every question
 * the dashboard already asks — is it paid, has it shipped, what was kept after
 * refunds — is answered by the same predicates in worker/snipcart.js, and no
 * card needs a second copy of its arithmetic. What marks one as Etsy's is
 * `source: 'etsy'`; see isEtsyOrder.
 *
 * It only reads. Nothing here ships, refunds, messages or edits anything on
 * Etsy: the scopes asked for are the two read ones, so Etsy would refuse a
 * write even if one were sent. Shipping an Etsy order still happens on Etsy,
 * and the order leaves the queue here once Etsy says it has gone.
 *
 * Three things it needs, and without any one of them the feature is simply off
 * and the dashboard is the website's orders alone, exactly as before:
 *
 *   ETSY_KEYSTRING, ETSY_SHARED_SECRET — the app's key from
 *       etsy.com/developers/your-apps, set with `wrangler secret put`.
 *   ETSY — a KV namespace. It holds the sign-in Etsy hands back: an access
 *       token good for an hour and the refresh token that buys the next one.
 *       Those change every hour, which is why they are in KV and not a secret.
 *
 * Then one click on the dashboard's Etsy card — Connect Etsy — signs the shop
 * in. See the README section "Etsy orders".
 */

import { esc, money, json, page, notice } from './lib.js';

const API = 'https://api.etsy.com/v3/application';
const TOKEN_URL = 'https://api.etsy.com/v3/public/oauth/token';
const AUTHORIZE_URL = 'https://www.etsy.com/oauth/connect';

/** Read-only, both of them. transactions_r is the receipts; shops_r finds the shop. */
const SCOPES = 'transactions_r shops_r';

export const ETSY_CALLBACK_PATH = '/dashboard/etsy/callback';
export const ETSY_CONNECT_PATH = '/dashboard/etsy/connect';

/** Etsy's ceiling for one page of receipts. */
const PAGE_SIZE = 100;

/**
 * Backstop on how far back one dashboard load will read: 1,000 orders. Past
 * that the card says so, the same way the Snipcart list does at 2,000.
 */
const MAX_PAGES = 10;

const TOKENS_KEY = 'tokens';
const PENDING_PREFIX = 'oauth:';

/** A sign-in started and never finished is forgotten after ten minutes. */
const PENDING_TTL = 600;

/** Refresh a token this close to its end rather than race it. */
const EXPIRY_MARGIN_MS = 120000;

/** Etsy listing titles run to 140 characters of search terms. This is a table. */
const NAME_LIMIT = 70;

/* ------------------------------------------------------------------ set up */

/**
 * What is missing before Etsy can be connected, as a list of names. Empty
 * means ready. The card prints these, so each is what would be typed to fix it.
 */
export function etsyMissing(env) {
  return [
    env?.ETSY_KEYSTRING ? '' : 'ETSY_KEYSTRING',
    env?.ETSY_SHARED_SECRET ? '' : 'ETSY_SHARED_SECRET',
    env?.ETSY ? '' : 'the ETSY KV namespace',
  ].filter(Boolean);
}

export function etsyConfigured(env) {
  return etsyMissing(env).length === 0;
}

/** Since February 2026 Etsy wants the key and its secret together, colon between. */
function apiKey(env) {
  return `${env.ETSY_KEYSTRING}:${env.ETSY_SHARED_SECRET}`;
}

export function isEtsyOrder(order) {
  return order?.source === 'etsy';
}

/* ------------------------------------------------------------------- oauth */

function base64Url(bytes) {
  let text = '';
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomToken(byteCount = 32) {
  return base64Url(crypto.getRandomValues(new Uint8Array(byteCount)));
}

async function sha256Base64Url(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return base64Url(new Uint8Array(digest));
}

/**
 * Starts the sign-in: a one-time `state` and PKCE verifier are kept in KV for
 * ten minutes, and the browser is sent to Etsy carrying only the challenge.
 * Returns the address to send it to.
 *
 * `redirectUri` has to be, character for character, a callback URL saved on
 * the app at etsy.com/developers/your-apps — Etsy refuses anything else.
 */
export async function startEtsyConnect(env, redirectUri) {
  const state = randomToken(18);
  const verifier = randomToken(48);

  await env.ETSY.put(PENDING_PREFIX + state, JSON.stringify({ verifier, redirectUri }), {
    expirationTtl: PENDING_TTL,
  });

  const query = new URLSearchParams({
    response_type: 'code',
    client_id: env.ETSY_KEYSTRING,
    redirect_uri: redirectUri,
    scope: SCOPES,
    state,
    code_challenge: await sha256Base64Url(verifier),
    code_challenge_method: 'S256',
  });
  return `${AUTHORIZE_URL}?${query}`;
}

async function tokenRequest(env, fields) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'x-api-key': apiKey(env),
    },
    body: new URLSearchParams({ client_id: env.ETSY_KEYSTRING, ...fields }).toString(),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    const why = body.error_description || body.error || `${res.status} ${res.statusText}`;
    throw new EtsyError(`Etsy would not issue a token: ${why}`, {
      // A refused refresh token is the one failure only signing in again fixes.
      reconnect: body.error === 'invalid_grant' || body.error === 'invalid_token',
    });
  }
  return body;
}

export class EtsyError extends Error {
  constructor(message, { reconnect = false } = {}) {
    super(message);
    this.name = 'EtsyError';
    this.reconnect = reconnect;
  }
}

/** What goes in KV after a grant. `previous` keeps the shop across refreshes. */
function tokenRecord(grant, previous = {}) {
  // Etsy prefixes the access token with the numeric user id: "12345678.xxxx".
  const userId = String(grant.access_token).split('.')[0];
  return {
    accessToken: grant.access_token,
    // A refresh may or may not hand back a new one. Keep the old if it didn't.
    refreshToken: grant.refresh_token || previous.refreshToken || '',
    expiresAt: Date.now() + (Number(grant.expires_in) || 3600) * 1000,
    userId: /^\d+$/.test(userId) ? userId : previous.userId || '',
    shopId: previous.shopId || '',
    shopName: previous.shopName || '',
    connectedAt: previous.connectedAt || new Date().toISOString(),
  };
}

async function readTokens(env) {
  try {
    const raw = await env.ETSY.get(TOKENS_KEY);
    const record = raw ? JSON.parse(raw) : null;
    return record && record.refreshToken ? record : null;
  } catch {
    return null;
  }
}

function saveTokens(env, record) {
  return env.ETSY.put(TOKENS_KEY, JSON.stringify(record));
}

export async function disconnectEtsy(env) {
  await env.ETSY.delete(TOKENS_KEY);
}

/**
 * The second half of the sign-in: Etsy sent the browser back with a code.
 * Trades it for tokens, finds the shop they belong to, and stores both.
 *
 * `state` has to be one this Worker issued in the last ten minutes, and it is
 * spent whether or not the trade works — a callback link is good exactly once.
 */
export async function finishEtsyConnect(env, { code, state }) {
  if (!code || !state) throw new EtsyError('Etsy sent back no sign-in code.');

  const key = PENDING_PREFIX + state;
  const raw = await env.ETSY.get(key);
  if (!raw) {
    throw new EtsyError('That sign-in link has expired or was already used. Start again from the dashboard.');
  }
  await env.ETSY.delete(key);
  const pending = JSON.parse(raw);

  const grant = await tokenRequest(env, {
    grant_type: 'authorization_code',
    redirect_uri: pending.redirectUri,
    code,
    code_verifier: pending.verifier,
  });

  let record = tokenRecord(grant, { connectedAt: new Date().toISOString() });
  record = { ...record, ...await findShop(env, record) };
  if (!record.shopId) {
    throw new EtsyError('Signed in, but that Etsy account has no shop on it.');
  }
  await saveTokens(env, record);
  return record;
}

/**
 * A token that will still be good for the next two minutes, refreshing first
 * if it wouldn't be. Returns null when nobody has connected yet.
 */
async function freshTokens(env) {
  const record = await readTokens(env);
  if (!record) return null;
  if (record.accessToken && record.expiresAt - EXPIRY_MARGIN_MS > Date.now()) return record;

  let grant;
  try {
    grant = await tokenRequest(env, { grant_type: 'refresh_token', refresh_token: record.refreshToken });
  } catch (err) {
    // Two dashboard tabs loading at once both try to refresh, and Etsy may
    // only honour the first. The loser checks whether the winner already
    // left a good token before calling it a failure.
    const again = await readTokens(env);
    if (again && again.accessToken !== record.accessToken && again.expiresAt > Date.now()) return again;
    throw err;
  }
  const next = tokenRecord(grant, record);
  await saveTokens(env, next);
  return next;
}

/* --------------------------------------------------------------------- api */

async function getJson(env, tokens, path) {
  const res = await fetch(API + path, {
    headers: {
      Accept: 'application/json',
      'x-api-key': apiKey(env),
      Authorization: 'Bearer ' + tokens.accessToken,
    },
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new EtsyError(
      `Etsy returned ${res.status} ${res.statusText}${detail ? ': ' + detail.slice(0, 200) : ''}`,
      { reconnect: res.status === 401 },
    );
  }
  return res.json();
}

/** The shop behind a sign-in. Asked once, at connect, and kept with the tokens. */
async function findShop(env, tokens) {
  try {
    const me = await getJson(env, tokens, '/users/me');
    if (me?.shop_id) {
      const shop = await getJson(env, tokens, '/shops/' + encodeURIComponent(me.shop_id)).catch(() => null);
      return { shopId: String(me.shop_id), shopName: String(shop?.shop_name || '') };
    }
  } catch { /* fall through to asking by owner */ }

  if (!tokens.userId) return {};
  const shop = await getJson(env, tokens, `/users/${encodeURIComponent(tokens.userId)}/shops`).catch(() => null);
  return shop?.shop_id
    ? { shopId: String(shop.shop_id), shopName: String(shop.shop_name || '') }
    : {};
}

/**
 * Every Etsy order the dashboard should know about, newest first, in the
 * dashboard's own order shape.
 *
 * Never throws, because Etsy having a bad minute must not cost the shop its
 * website orders. What happened is in `state`:
 *
 *   'off'          not set up on the Worker — `missing` says what
 *   'disconnected' set up, nobody has signed in yet
 *   'ok'           read; `orders` is the list
 *   'error'        Etsy refused or failed — `error` says how, and `reconnect`
 *                  is true when signing in again is what fixes it
 *
 * `orders` is empty in every state but 'ok', so the caller can spread it into
 * the list without looking.
 */
export async function getEtsyOrders(env) {
  const missing = etsyMissing(env);
  if (missing.length) return { state: 'off', orders: [], missing };

  let tokens = null;
  try {
    tokens = await freshTokens(env);
    if (!tokens) return { state: 'disconnected', orders: [] };

    const path = (offset) => `/shops/${encodeURIComponent(tokens.shopId)}/receipts` +
      `?limit=${PAGE_SIZE}&offset=${offset}&sort_on=created&sort_order=desc`;

    const first = await getJson(env, tokens, path(0));
    const receipts = [...(first.results || [])];
    const total = Number(first.count) || receipts.length;
    const pagesNeeded = Math.ceil(total / PAGE_SIZE);
    const pages = Math.min(pagesNeeded, MAX_PAGES);

    // One page at a time past the first. Etsy counts requests per second, and
    // a shop with more than a hundred orders is still only a handful of pages.
    for (let p = 1; p < pages; p++) {
      const next = await getJson(env, tokens, path(p * PAGE_SIZE));
      receipts.push(...(next.results || []));
    }

    return {
      state: 'ok',
      orders: receipts.map(normalizeReceipt).filter(Boolean),
      shopName: tokens.shopName || '',
      truncated: pagesNeeded > MAX_PAGES,
    };
  } catch (err) {
    return {
      state: 'error',
      orders: [],
      shopName: tokens?.shopName || '',
      error: String(err?.message || err).slice(0, 300),
      reconnect: Boolean(err?.reconnect),
    };
  }
}

/* --------------------------------------------------------------- reshaping */

/** Etsy money is { amount: 4500, divisor: 100, currency_code: 'USD' }. */
export function etsyMoney(value) {
  if (!value || typeof value !== 'object') return 0;
  const divisor = Number(value.divisor) || 100;
  const amount = Number(value.amount);
  return isFinite(amount) ? amount / divisor : 0;
}

function isoFromSeconds(seconds) {
  const n = Number(seconds);
  if (!n || !isFinite(n)) return '';
  const d = new Date(n * 1000);
  return isNaN(d) ? '' : d.toISOString();
}

function clipName(title) {
  const text = String(title || '').replace(/\s+/g, ' ').trim();
  if (text.length <= NAME_LIMIT) return text;
  const cut = text.slice(0, NAME_LIMIT);
  // Back to the last whole word, unless that throws away most of the line.
  const space = cut.lastIndexOf(' ');
  return (space > NAME_LIMIT * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,|\-–—:;]+$/, '') + '…';
}

/** Where the shop opens this order on Etsy. */
export function etsyOrderUrl(receiptId) {
  return 'https://www.etsy.com/your/orders/sold?order_id=' + encodeURIComponent(String(receiptId));
}

/**
 * One Etsy receipt as the dashboard's order record. Returns null for anything
 * without an id, so a malformed row is skipped rather than drawn as a blank.
 *
 * The decisions in here, each of which changes a number on the page:
 *
 * - **Total is what the buyer paid less the sales tax.** Etsy collects that
 *   tax and sends it to the state itself; it never reaches the shop, so it is
 *   not revenue. Etsy's own fees are NOT taken off — the website's figures
 *   don't take Stripe's off either, and the two have to mean the same thing.
 * - **Shipped is Etsy's word for it.** Marked shipped there, or completed.
 * - **Ship-by is the date Etsy showed the buyer**, when it gives one. The
 *   website's lead times are the website's promise, not Etsy's.
 * - **Digital items are left off** the items list. There is nothing to build.
 */
export function normalizeReceipt(receipt) {
  const id = receipt?.receipt_id;
  if (id === undefined || id === null || id === '') return null;

  const status = String(receipt.status || '').trim().toLowerCase();
  const cancelled = status === 'canceled' || status === 'cancelled';
  const fullyRefunded = status === 'fully refunded';
  const shipped = Boolean(receipt.is_shipped) || status === 'completed';
  const paid = Boolean(receipt.is_paid) || status === 'paid' || status === 'completed';

  const tax = etsyMoney(receipt.total_tax_cost) + etsyMoney(receipt.total_vat_cost);
  const total = Math.max(0, etsyMoney(receipt.grandtotal) - tax);
  const refunded = (Array.isArray(receipt.refunds) ? receipt.refunds : [])
    .reduce((sum, r) => sum + etsyMoney(r?.amount), 0);

  const physical = (Array.isArray(receipt.transactions) ? receipt.transactions : [])
    .filter((t) => t && !t.is_digital);

  const items = physical.map((t) => {
    const quantity = Math.max(1, Number(t.quantity) || 1);
    const price = etsyMoney(t.price);
    return {
      // Per listing, so the build list gathers the same Etsy listing together.
      id: 'etsy-' + (t.listing_id ?? t.transaction_id ?? ''),
      name: clipName(t.title) || 'Etsy item',
      quantity,
      price,
      totalPrice: price * quantity,
      // What the buyer picked and typed. "Personalization" is the one that
      // gets cut into the leather — see CRITICAL_FIELD in worker/slip.js.
      customFields: (Array.isArray(t.variations) ? t.variations : [])
        .filter((v) => v && String(v.formatted_value ?? '').trim())
        .map((v) => ({ name: String(v.formatted_name || 'Option'), value: String(v.formatted_value) })),
    };
  });

  // The latest of the lines' dates: the box goes out as one box.
  const expected = physical.map((t) => Number(t.expected_ship_date) || 0).filter(Boolean);
  const shipment = (Array.isArray(receipt.shipments) ? receipt.shipments : [])
    .find((s) => s && String(s.tracking_code || '').trim());
  const currency = String(receipt.grandtotal?.currency_code || 'usd').toLowerCase();

  return {
    source: 'etsy',
    token: 'etsy-' + id,
    invoiceNumber: 'Etsy ' + id,
    etsyUrl: etsyOrderUrl(id),
    creationDate: isoFromSeconds(receipt.created_timestamp ?? receipt.create_timestamp),
    status: cancelled ? 'Cancelled' : shipped ? 'Shipped' : 'Processed',
    paymentStatus: fullyRefunded ? 'Refunded' : paid ? 'Paid' : 'Pending',
    currency,
    grandTotal: total,
    // Never more than the order: a refund that included the tax would
    // otherwise read as more handed back than was ever counted.
    refundsAmount: Math.min(refunded, total),
    email: String(receipt.buyer_email || ''),
    shippingAddress: {
      fullName: String(receipt.name || ''),
      address1: String(receipt.first_line || ''),
      address2: String(receipt.second_line || ''),
      city: String(receipt.city || ''),
      province: String(receipt.state || ''),
      postalCode: String(receipt.zip || ''),
      country: String(receipt.country_iso || ''),
    },
    items,
    notes: [
      String(receipt.message_from_buyer || '').trim(),
      receipt.is_gift ? 'Gift' + (receipt.gift_message ? ': ' + String(receipt.gift_message).trim() : '') : '',
    ].filter(Boolean).join('\n'),
    shipBy: expected.length ? isoFromSeconds(Math.max(...expected)) : '',
    trackingNumber: shipment ? String(shipment.tracking_code).trim() : '',
    trackingUrl: '',
  };
}

/* --------------------------------------------------------------- rendering */

/**
 * The order number, opening the order on Etsy in a new tab. It reads
 * "Etsy 3312345678", which is all the label a row needs to say whose it is.
 */
export function etsyOrderLink(order) {
  return `<a class="mono" href="${esc(order.etsyUrl || '#')}" target="_blank" rel="noopener noreferrer">${
    esc(order.invoiceNumber || order.token)
  }</a>`;
}

/**
 * What goes across the top of the dashboard when Etsy is connected and the
 * read failed. The numbers under it are the website alone, and a page that
 * looked complete while half the orders were missing is the one thing this
 * must not be.
 */
export function etsyBannerText(etsy) {
  if (etsy?.state !== 'error') return '';
  return 'Etsy orders could not be read just now, so everything below is the website only. ' +
    (etsy.reconnect ? 'Etsy wants the shop signed in again — see the Etsy card.' : 'Refresh in a minute.');
}

/**
 * The Etsy card: whether it is connected, what it added, and the one button
 * that fixes whichever state it is in.
 *
 * `inRange` is the order list for the window the page is showing, `all` is
 * everything, and the three functions are the dashboard's own tests for a
 * sale, what one is worth, and what is still owed — passed in rather than
 * imported so this card can never count differently from the tiles above it.
 */
export function renderEtsyCard(etsy, {
  inRange = [], all = [], rangeLabel = '', isSale = () => false, worth = () => 0, owed = () => false,
} = {}) {
  if (!etsy) return '';
  const head = (note) => `<div class="cardhead"><h2>Etsy</h2>${
    note ? `<span class="cardnote">${note}</span>` : ''
  }</div>`;
  const connect = (label) =>
    `<a class="btn" href="${ETSY_CONNECT_PATH}">${esc(label)}</a>`;

  if (etsy.state === 'off') {
    return `<section id="etsy" class="card etsycard">
    ${head('not set up')}
    <p class="hint">Etsy orders can show here beside the website's. Still needed on the Worker:
      <strong>${esc((etsy.missing || []).join(', '))}</strong>. The steps are in the README under
      <em>Etsy orders</em>. Until then this dashboard is the website's orders only.</p>
  </section>`;
  }

  if (etsy.state === 'disconnected') {
    return `<section id="etsy" class="card etsycard">
    ${head('not connected')}
    <p class="hint">One click signs the shop in. Etsy will ask you to allow this dashboard to
      <strong>read</strong> your orders &mdash; it never asks to change anything, and nothing here can.</p>
    <div class="panelfoot">${connect('Connect Etsy')}</div>
  </section>`;
  }

  if (etsy.state === 'error') {
    return `<section id="etsy" class="card etsycard">
    ${head('<span class="pill bad">not reading</span>')}
    <p class="hint">${esc(etsy.error || 'Etsy did not answer.')}</p>
    <div class="panelfoot">
      ${connect(etsy.reconnect ? 'Sign in to Etsy again' : 'Reconnect Etsy')}
      <button type="button" class="btn ghost" id="etsyoff">Disconnect</button>
    </div>
  </section>`;
  }

  const mine = (list) => list.filter(isEtsyOrder);
  const figures = (list) => {
    const sales = mine(list).filter(isSale);
    return { count: sales.length, revenue: mine(list).reduce((sum, o) => sum + (worth(o) || 0), 0) };
  };
  const windowed = figures(inRange);
  const lifetime = figures(all);
  const waiting = mine(all).filter(owed).length;

  return `<section id="etsy" class="card etsycard">
    ${head(`<span class="pill good">connected</span>${etsy.shopName ? ' ' + esc(etsy.shopName) : ''}`)}
    <table class="mini etsyfigs">
      <tbody>
        <tr><td>${esc(rangeLabel || 'This window')}</td>
          <td class="num soft">${windowed.count} order${windowed.count === 1 ? '' : 's'}</td>
          <td class="num strong">${esc(money(windowed.revenue, 'usd'))}</td></tr>
        <tr><td>All time</td>
          <td class="num soft">${lifetime.count} order${lifetime.count === 1 ? '' : 's'}</td>
          <td class="num strong">${esc(money(lifetime.revenue, 'usd'))}</td></tr>
        <tr><td>Still to ship</td>
          <td class="num soft">${waiting} order${waiting === 1 ? '' : 's'}</td>
          <td class="num"><a href="https://www.etsy.com/your/orders/sold" target="_blank" rel="noopener noreferrer">Open on Etsy &nearr;</a></td></tr>
      </tbody>
    </table>
    <p class="hint">These are already counted in the tiles, the chart, the build list, the ship queue and the
      order list above &mdash; this is just Etsy's share of them. Totals leave out the sales tax Etsy collects
      and keeps, and are before Etsy's fees. Etsy orders ship on Etsy; they leave the queue here once Etsy
      marks them shipped.${etsy.truncated ? ' Only the most recent 1,000 Etsy orders are read.' : ''}</p>
    <div class="panelfoot"><button type="button" class="btn ghost" id="etsyoff">Disconnect</button></div>
  </section>`;
}

export const ETSY_STYLES = `
.etsycard .etsyfigs{max-width:520px;margin-bottom:12px}
.etsycard .etsyfigs td{padding:7px 0}
tr.etsyrow .shipcell .soft{display:block;margin-top:5px;font-size:11px}
`;

export const ETSY_SCRIPT = `
(function(){
  var off = document.getElementById('etsyoff');
  if (!off) return;
  off.addEventListener('click', function(){
    if (!confirm('Disconnect Etsy? Its orders come off this dashboard until you connect again. Nothing changes on Etsy.')) return;
    off.disabled = true;
    fetch('/dashboard/api/etsy/disconnect', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-rawhide-dashboard': '1' },
      body: '{}'
    }).then(function(res){
      if (!res.ok) throw new Error('failed');
      location.reload();
    }).catch(function(){
      off.disabled = false;
      alert('Could not disconnect just now. Try again.');
    });
  });
})();
`;

/* ------------------------------------------------------------------ routes */

function setupNeeded(env) {
  return page('Etsy', notice(
    'Etsy is not set up on the Worker yet.',
    `Still needed: ${esc(etsyMissing(env).join(', '))}. See “Etsy orders” in the README, then come back to the <a href="/dashboard#etsy">dashboard</a>.`,
  ), { status: 503 });
}

/** GET /dashboard/etsy/connect — off to Etsy to sign in. Behind the login. */
export async function handleEtsyConnect(request, env, url) {
  if (request.method !== 'GET') return json({ error: 'Use GET.' }, 405);
  if (!etsyConfigured(env)) return setupNeeded(env);

  const target = await startEtsyConnect(env, url.origin + ETSY_CALLBACK_PATH);
  return new Response(null, { status: 302, headers: { location: target, 'cache-control': 'no-store' } });
}

/** GET /dashboard/etsy/callback — Etsy sends the browser back here. */
export async function handleEtsyCallback(request, env, url) {
  if (request.method !== 'GET') return json({ error: 'Use GET.' }, 405);
  if (!etsyConfigured(env)) return setupNeeded(env);

  const sorry = (title, detail, status = 400) => page('Etsy', notice(
    title, `${esc(detail)} <a href="/dashboard#etsy">Back to the dashboard</a>.`,
  ), { status });

  // Pressing Deny on Etsy's screen comes back as ?error=access_denied.
  if (url.searchParams.get('error')) {
    return sorry('Etsy was not connected.',
      url.searchParams.get('error_description') || url.searchParams.get('error'));
  }

  try {
    await finishEtsyConnect(env, {
      code: url.searchParams.get('code'),
      state: url.searchParams.get('state'),
    });
  } catch (err) {
    return sorry('Etsy was not connected.', String(err?.message || err), err instanceof EtsyError ? 400 : 502);
  }
  return new Response(null, { status: 302, headers: { location: '/dashboard#etsy', 'cache-control': 'no-store' } });
}

/** POST /dashboard/api/etsy/disconnect — forget the sign-in. */
export async function handleEtsyDisconnect(request, env) {
  if (!env.ETSY) return json({ error: 'Etsy storage is not set up.' }, 503);
  await disconnectEtsy(env);
  return json({ ok: true });
}
