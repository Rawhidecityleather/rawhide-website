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
 * `orders` is safe to spread into the list in every state. Outside 'ok' it
 * holds only the orders added from a file (see "from a file" below), which is
 * none at all unless the shop has uploaded one; `manualCount` says how many of
 * the orders came that way.
 */
export async function getEtsyOrders(env) {
  // Both never throw. The orders added from a file ride along whatever state
  // the live connection is in — they are the stopgap for when it isn't there.
  const [live, manual] = await Promise.all([readLiveOrders(env), readManual(env)]);

  // Etsy's own answer wins: an order in both is the same order, and the live
  // copy knows whether it has shipped since the file was made.
  const seen = new Set(live.orders.map((o) => o.token));
  const extra = manual.orders.filter((o) => !seen.has(o.token));

  return {
    ...live,
    orders: [...live.orders, ...extra],
    // Whether a file can be added at all: it only needs the KV namespace.
    manualReady: Boolean(env?.ETSY),
    manualCount: extra.length,
    manualAt: manual.updatedAt,
  };
}

/** The live half of getEtsyOrders: Etsy asked directly, with the shop's sign-in. */
async function readLiveOrders(env) {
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

/* ------------------------------------------------------------- from a file */

/**
 * Etsy orders without the connection: the shop downloads the "Order Items"
 * CSV from Etsy (Shop Manager > Settings > Options > Download Data) and
 * uploads it on the Etsy card. It exists because Etsy reviews a new API key
 * before it works, and the bench cannot wait on that.
 *
 * The orders are kept in one KV record and come out of getEtsyOrders in the
 * same shape as live ones, marked `manual: true`. A later file updates the
 * orders it mentions and leaves the rest alone, so uploading December does not
 * drop a November order that is still on the bench — and an order shipped
 * since the last file flips to Shipped when the next one says so.
 */

const MANUAL_KEY = 'manual';

/** One CSV, generously. A year of orders for a shop this size is a few hundred KB. */
export const MANUAL_CSV_LIMIT = 2 * 1024 * 1024;

/** Kept at most. Oldest go first; by then they are long shipped. */
const MANUAL_ORDER_LIMIT = 1500;

async function readManual(env) {
  if (!env?.ETSY) return { orders: [], updatedAt: '' };
  try {
    const raw = await env.ETSY.get(MANUAL_KEY);
    const record = raw ? JSON.parse(raw) : null;
    const orders = (Array.isArray(record?.orders) ? record.orders : [])
      .filter((o) => o && typeof o.token === 'string' && o.token.startsWith('etsy-'));
    return { orders, updatedAt: String(record?.updatedAt || '') };
  } catch {
    return { orders: [], updatedAt: '' };
  }
}

function saveManual(env, orders) {
  const kept = orders
    .toSorted((a, b) => String(b.creationDate).localeCompare(String(a.creationDate)))
    .slice(0, MANUAL_ORDER_LIMIT);
  return env.ETSY.put(MANUAL_KEY, JSON.stringify({ orders: kept, updatedAt: new Date().toISOString() }));
}

/**
 * A CSV as rows of cells. Handles what a spreadsheet export actually does:
 * quoted cells with commas, doubled quotes and line breaks inside them, a
 * byte-order mark on the first cell, and either kind of line ending.
 */
export function parseCsv(text) {
  const src = String(text || '').replace(/^﻿/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      rows.push(row); row = [];
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}

/** Etsy escapes what a buyer typed as HTML before putting it in the file. */
function unescapeHtml(text) {
  return String(text ?? '')
    .replace(/&quot;/g, '"').replace(/&#0*39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/**
 * The Variations cell: "Leather color:Black,Personalization:ENGINE 7, B shift".
 * Split only at a comma that starts a new "Name:" — what the buyer typed can
 * have commas of its own, and a comma followed by a space is theirs.
 */
export function parseVariations(cell) {
  const text = unescapeHtml(cell).trim();
  if (!text) return [];
  return text.split(/,(?=[^\s,:][^,:]{0,40}:)/)
    .map((part) => {
      const at = part.indexOf(':');
      return at < 0
        ? { name: 'Option', value: part.trim() }
        : { name: part.slice(0, at).trim() || 'Option', value: part.slice(at + 1).trim() };
    })
    // Etsy writes this in the box when a buyer left Personalization empty.
    .filter((f) => f.value && !/^not requested on this item\.?$/i.test(f.value));
}

/** "12/08/26" or "12/08/2026" (month first, as Etsy writes it) at noon UTC. */
function csvDate(text) {
  const m = String(text || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  if (!m) {
    const d = new Date(String(text || '').trim());
    return String(text || '').trim() && !isNaN(d) ? d.toISOString() : '';
  }
  const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  const d = new Date(Date.UTC(year, Number(m[1]) - 1, Number(m[2]), 12));
  return isNaN(d) ? '' : d.toISOString();
}

const dollars = (text) => {
  const n = Number(String(text ?? '').replace(/[^0-9.\-]/g, ''));
  return isFinite(n) ? n : 0;
};

/** The columns this needs, by the names Etsy gives them. The first two are required. */
const CSV_COLUMNS = {
  orderId: ['order id'],
  itemName: ['item name'],
  saleDate: ['sale date'],
  quantity: ['quantity'],
  price: ['price'],
  itemTotal: ['item total'],
  discount: ['discount amount'],
  shipping: ['order shipping'],
  shippingDiscount: ['shipping discount'],
  currency: ['currency'],
  transactionId: ['transaction id'],
  listingId: ['listing id'],
  dateShipped: ['date shipped'],
  shipName: ['ship name'],
  buyer: ['buyer'],
  address1: ['ship address1', 'ship address 1'],
  address2: ['ship address2', 'ship address 2'],
  city: ['ship city'],
  state: ['ship state'],
  zip: ['ship zipcode', 'ship zip'],
  country: ['ship country'],
  variations: ['variations'],
  // The "Orders" download names a few things differently, and has these extra.
  fullName: ['full name'],
  street1: ['street 1'],
  street2: ['street 2'],
  orderValue: ['order value'],
  orderShipping: ['shipping'],
  itemCount: ['number of items'],
  sku: ['sku'],
};

/** Stands in for the item on an order read from the "Orders" file, which names none. */
export const UNKNOWN_ITEM = 'Etsy order (item not in the file)';
const UNKNOWN_NOTE = 'What to build is not in the file this came from. Open the order on Etsy for the item, ' +
  'the options and the personalization — or add Etsy\'s "Order Items" file and it fills in here.';

/**
 * Etsy's Order Items CSV as dashboard orders — one row per line item in the
 * file, gathered back into one order per Order ID.
 *
 * Returns { orders, problem }. `problem` is a sentence for the shop when the
 * file is not that file (the usual mistake is the "Orders" download, which has
 * no item names in it); `orders` is then empty and nothing should be saved.
 *
 * The same decisions as normalizeReceipt, as far as the file allows: the total
 * leaves out sales tax and is before Etsy's fees; a row with a Date Shipped is
 * shipped. What the file does not carry is the date Etsy promised the buyer,
 * so these fall back to the website's lead times, counted from the sale date.
 */
export function ordersFromEtsyCsv(text) {
  const rows = parseCsv(text);
  if (rows.length < 2) return { orders: [], problem: 'That file has no orders in it.' };

  const header = rows[0].map((h) => String(h).trim().toLowerCase());
  const col = {};
  for (const [key, names] of Object.entries(CSV_COLUMNS)) {
    col[key] = header.findIndex((h) => names.includes(h));
  }
  if (col.orderId < 0) {
    return {
      orders: [],
      problem: 'That does not look like one of Etsy\'s order files — it has no Order ID column. ' +
        'On Etsy\'s Download Data page, pick Order Items and download again.',
    };
  }

  const at = (row, key) => (col[key] < 0 ? '' : String(row[col[key]] ?? '').trim());

  // No Item Name column: this is the "Orders" download, one row per order,
  // with who and how much but not what. Still worth having — it puts the
  // order on the bench with its link to Etsy — and the Order Items file fills
  // in the rest later. See importEtsyCsv.
  if (col.itemName < 0) return ordersFromSummaryRows(rows.slice(1), at);
  const byId = new Map();

  for (const row of rows.slice(1)) {
    const id = at(row, 'orderId').replace(/[^0-9A-Za-z_-]/g, '');
    if (!id) continue;

    let order = byId.get(id);
    if (!order) {
      const name = unescapeHtml(at(row, 'shipName') || at(row, 'buyer'));
      order = {
        source: 'etsy',
        manual: true,
        token: 'etsy-' + id,
        invoiceNumber: 'Etsy ' + id,
        etsyUrl: etsyOrderUrl(id),
        creationDate: csvDate(at(row, 'saleDate')),
        status: at(row, 'dateShipped') ? 'Shipped' : 'Processed',
        paymentStatus: 'Paid',
        currency: (at(row, 'currency') || 'usd').toLowerCase(),
        // Shipping is repeated on every row of an order; it is counted once.
        grandTotal: Math.max(0, dollars(at(row, 'shipping')) - dollars(at(row, 'shippingDiscount'))),
        refundsAmount: 0,
        email: '',
        shippingAddress: {
          fullName: name,
          address1: unescapeHtml(at(row, 'address1')),
          address2: unescapeHtml(at(row, 'address2')),
          city: unescapeHtml(at(row, 'city')),
          province: at(row, 'state'),
          postalCode: at(row, 'zip'),
          country: at(row, 'country'),
        },
        items: [],
        notes: '',
        shipBy: '',
        trackingNumber: '',
        trackingUrl: '',
      };
      byId.set(id, order);
    }

    const quantity = Math.max(1, Math.round(dollars(at(row, 'quantity'))) || 1);
    const price = dollars(at(row, 'price'));
    // Item Total is already price × quantity less the discount; without the
    // column, work it out.
    const lineTotal = col.itemTotal >= 0 && at(row, 'itemTotal') !== ''
      ? dollars(at(row, 'itemTotal'))
      : Math.max(0, price * quantity - dollars(at(row, 'discount')));

    order.items.push({
      id: 'etsy-' + (at(row, 'listingId') || at(row, 'transactionId') || id),
      name: clipName(unescapeHtml(at(row, 'itemName'))) || 'Etsy item',
      quantity,
      price,
      totalPrice: lineTotal,
      customFields: parseVariations(at(row, 'variations')),
    });
    order.grandTotal += lineTotal;
    // Any line still unshipped keeps the whole order on the bench.
    if (!at(row, 'dateShipped')) order.status = 'Processed';
  }

  const orders = [...byId.values()].map((o) => ({ ...o, grandTotal: Math.round(o.grandTotal * 100) / 100 }));
  return orders.length
    ? { orders, problem: '' }
    : { orders: [], problem: 'That file has no orders in it.' };
}

/** The "Orders" download: one row an order, no items. See ordersFromEtsyCsv. */
function ordersFromSummaryRows(rows, at) {
  const orders = [];
  const seen = new Set();

  for (const row of rows) {
    const id = at(row, 'orderId').replace(/[^0-9A-Za-z_-]/g, '');
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const value = dollars(at(row, 'orderValue'));
    const total = Math.max(0, value - dollars(at(row, 'discount'))
      + dollars(at(row, 'orderShipping')) - dollars(at(row, 'shippingDiscount')));
    const count = Math.max(1, Math.round(dollars(at(row, 'itemCount'))) || 1);
    const sku = unescapeHtml(at(row, 'sku'));

    orders.push({
      source: 'etsy',
      manual: true,
      // What marks it as waiting on the Order Items file for its real lines.
      itemsUnknown: true,
      token: 'etsy-' + id,
      invoiceNumber: 'Etsy ' + id,
      etsyUrl: etsyOrderUrl(id),
      creationDate: csvDate(at(row, 'saleDate')),
      status: at(row, 'dateShipped') ? 'Shipped' : 'Processed',
      paymentStatus: 'Paid',
      currency: (at(row, 'currency') || 'usd').toLowerCase(),
      grandTotal: Math.round(total * 100) / 100,
      refundsAmount: 0,
      email: '',
      shippingAddress: {
        fullName: unescapeHtml(at(row, 'fullName') || at(row, 'shipName') || at(row, 'buyer')),
        address1: unescapeHtml(at(row, 'street1') || at(row, 'address1')),
        address2: unescapeHtml(at(row, 'street2') || at(row, 'address2')),
        city: unescapeHtml(at(row, 'city')),
        province: at(row, 'state'),
        postalCode: at(row, 'zip'),
        country: at(row, 'country'),
      },
      items: [{
        id: 'etsy-unknown',
        // A SKU is the one hint the file gives about what was bought.
        name: sku ? clipName(sku) : UNKNOWN_ITEM,
        quantity: count,
        price: total / count,
        totalPrice: total,
        customFields: [],
      }],
      notes: UNKNOWN_NOTE,
      shipBy: '',
      trackingNumber: '',
      trackingUrl: '',
    });
  }

  return orders.length
    ? { orders, problem: '' }
    : { orders: [], problem: 'That file has no orders in it.' };
}

/**
 * Adds a file's orders to what is kept. Returns what happened, for the card:
 * how many were new, how many were already there and refreshed, how many of
 * the file's orders are still to ship.
 *
 * An order marked shipped by hand on the dashboard stays shipped even if an
 * older file is uploaded again afterwards. And an order whose real lines are
 * already known keeps them when the "Orders" file, which has none, comes in
 * after: that file can say it shipped, but not replace what to build with a
 * placeholder.
 *
 * `only` narrows the file to the orders that pass it — the shop asking for
 * just the ones still to ship, say.
 */
export async function importEtsyCsv(env, text, { only = null } = {}) {
  const parsed = ordersFromEtsyCsv(text);
  if (parsed.problem) return { ok: false, error: parsed.problem };
  const orders = only ? parsed.orders.filter(only) : parsed.orders;

  const existing = await readManual(env);
  const byToken = new Map(existing.orders.map((o) => [o.token, o]));
  let added = 0;
  let updated = 0;

  for (const order of orders) {
    const before = byToken.get(order.token);
    if (before) updated += 1; else added += 1;

    let next = order;
    if (order.itemsUnknown && before && !before.itemsUnknown) {
      const { itemsUnknown, ...known } = order;
      next = { ...known, items: before.items, notes: before.notes, grandTotal: before.grandTotal };
    }
    byToken.set(order.token, before?.shippedHere
      ? { ...next, status: 'Shipped', shippedHere: before.shippedHere }
      : next);
  }

  await saveManual(env, [...byToken.values()]);
  return {
    ok: true,
    added,
    updated,
    open: orders.filter((o) => byToken.get(o.token).status !== 'Shipped').length,
    // How many of them are still waiting on the Order Items file for what to build.
    unknown: orders.filter((o) => byToken.get(o.token).itemsUnknown).length,
  };
}

/** One hand-added order, shipped on Etsy: off the queue without waiting for a new file. */
export async function markManualShipped(env, token) {
  const existing = await readManual(env);
  const order = existing.orders.find((o) => o.token === token);
  if (!order) return false;
  order.status = 'Shipped';
  order.shippedHere = new Date().toISOString();
  await saveManual(env, existing.orders);
  return true;
}

export async function clearManual(env) {
  await env.ETSY.delete(MANUAL_KEY);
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
 * read failed. A page that looked complete while half the orders were missing
 * is the one thing this must not be.
 */
export function etsyBannerText(etsy) {
  if (etsy?.state !== 'error') return '';
  const what = etsy.manualCount
    ? 'Etsy could not be read just now, so the Etsy orders below are only the ones added from a file. '
    : 'Etsy orders could not be read just now, so everything below is the website only. ';
  return what + (etsy.reconnect ? 'Etsy wants the shop signed in again — see the Etsy card.' : 'Refresh in a minute.');
}

/** The file picker: Etsy's orders without the connection. See "from a file" above. */
function renderFileBlock(etsy) {
  if (!etsy.manualReady) return '';
  // Connected and nothing left over from a file: there is nothing to offer.
  if (etsy.state === 'ok' && !etsy.manualCount) return '';

  const have = etsy.manualCount
    ? `<p class="etsyhave"><strong>${etsy.manualCount}</strong> Etsy order${etsy.manualCount === 1 ? '' : 's'}
        on this dashboard came from a file${etsy.manualAt ? `, last added ${esc(shortDay(etsy.manualAt))}` : ''}.
        <button type="button" class="btn tiny ghost" id="etsyclear">Remove them all</button></p>`
    : '';

  if (etsy.state === 'ok') {
    return `<div class="etsyfile">${have}</div>`;
  }

  return `<div class="etsyfile">
      <h3>Add Etsy orders from a file</h3>
      <p class="hint">No connection needed. On Etsy: <strong>Shop Manager &rarr; Settings &rarr; Options &rarr;
        Download Data</strong>, choose <strong>Order Items</strong> and the month, and download the CSV. Then pick
        that file here. (The plain <em>Orders</em> file works too, but it does not say what was bought, so those
        orders show without their item or personalization until the Order Items file is added.) The orders go into the tiles, the build list, the ship queue and the order list.
        Add a newer file any time: it updates the orders it mentions and leaves the rest alone.
        <a href="https://www.etsy.com/your/shops/me/download" target="_blank" rel="noopener noreferrer">Open Etsy's download page &nearr;</a></p>
      <div class="panelfoot">
        <input type="file" id="etsycsv" accept=".csv,text/csv">
        <button type="button" class="btn" id="etsyadd">Add to the dashboard</button>
        <span class="soft" id="etsynote" role="status" aria-live="polite"></span>
      </div>
      ${have}
    </div>`;
}

function shortDay(iso) {
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' });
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

  const mine = (list) => list.filter(isEtsyOrder);
  const figures = (list) => {
    const sales = mine(list).filter(isSale);
    return { count: sales.length, revenue: mine(list).reduce((sum, o) => sum + (worth(o) || 0), 0) };
  };
  // Etsy's share of the numbers above, whenever there are Etsy orders at all —
  // read live or added from a file.
  const share = () => {
    if (!mine(all).length) return '';
    const windowed = figures(inRange);
    const lifetime = figures(all);
    const waiting = mine(all).filter(owed).length;
    return `<table class="mini etsyfigs">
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
      and keeps, and are before Etsy's fees.</p>`;
  };

  if (etsy.state === 'off') {
    return `<section id="etsy" class="card etsycard">
    ${head(etsy.manualCount ? 'from a file' : 'not set up')}
    ${share()}
    ${renderFileBlock(etsy)}
    <p class="hint">${etsy.manualReady ? 'To have Etsy read on its own instead, the Worker still needs' : `Etsy orders can show here beside the website's. Still needed on the Worker:`}
      <strong>${esc((etsy.missing || []).join(', '))}</strong>. The steps are in the README under
      <em>Etsy orders</em>.${etsy.manualReady ? '' : ' Until then this dashboard is the website\'s orders only.'}</p>
  </section>`;
  }

  if (etsy.state === 'disconnected') {
    return `<section id="etsy" class="card etsycard">
    ${head(etsy.manualCount ? 'from a file' : 'not connected')}
    ${share()}
    <p class="hint">One click signs the shop in. Etsy will ask you to allow this dashboard to
      <strong>read</strong> your orders &mdash; it never asks to change anything, and nothing here can.</p>
    <div class="panelfoot">${connect('Connect Etsy')}</div>
    ${renderFileBlock(etsy)}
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
    ${share()}
    ${renderFileBlock(etsy)}
  </section>`;
  }

  return `<section id="etsy" class="card etsycard">
    ${head(`<span class="pill good">connected</span>${etsy.shopName ? ' ' + esc(etsy.shopName) : ''}`)}
    ${share() || '<p class="hint">Connected. No Etsy orders yet.</p>'}
    <p class="hint">Etsy orders ship on Etsy; they leave the queue here once Etsy
      marks them shipped.${etsy.truncated ? ' Only the most recent 1,000 Etsy orders are read.' : ''}</p>
    ${renderFileBlock(etsy)}
    <div class="panelfoot"><button type="button" class="btn ghost" id="etsyoff">Disconnect</button></div>
  </section>`;
}

export const ETSY_STYLES = `
.etsycard .etsyfigs{max-width:520px;margin-bottom:12px}
.etsycard .etsyfigs td{padding:7px 0}
.etsyfile{margin-top:14px;padding-top:14px;border-top:1px solid var(--line)}
.etsyfile h3{margin:0 0 8px;font-family:var(--display);text-transform:uppercase;letter-spacing:.08em;font-size:12px}
.etsyfile .etsyhave{margin:12px 0 0;font-size:12.5px}
tr.etsyrow .shipcell .soft{display:block;margin-top:5px;font-size:11px}
tr.etsyrow .shipcell .etsydone{margin-top:6px}
`;

export const ETSY_SCRIPT = `
(function(){
  function post(path, body){
    return fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-rawhide-dashboard': '1' },
      body: JSON.stringify(body || {})
    }).then(function(res){
      return res.json().catch(function(){ return {}; }).then(function(data){
        if (!res.ok) throw new Error(data.error || 'That did not work. Try again.');
        return data;
      });
    });
  }

  var off = document.getElementById('etsyoff');
  if (off) off.addEventListener('click', function(){
    if (!confirm('Disconnect Etsy? Its orders come off this dashboard until you connect again. Nothing changes on Etsy.')) return;
    off.disabled = true;
    post('/dashboard/api/etsy/disconnect').then(function(){ location.reload(); })
      .catch(function(err){ off.disabled = false; alert(err.message); });
  });

  var add = document.getElementById('etsyadd');
  var file = document.getElementById('etsycsv');
  var note = document.getElementById('etsynote');
  if (add && file) add.addEventListener('click', function(){
    var picked = file.files && file.files[0];
    if (!picked) { note.textContent = 'Pick the CSV you downloaded from Etsy first.'; return; }
    add.disabled = true;
    note.textContent = 'Reading the file…';
    picked.text().then(function(text){
      return post('/dashboard/api/etsy/file', { action: 'add', csv: text });
    }).then(function(data){
      note.textContent = data.added + ' new, ' + data.updated + ' updated, ' + data.open + ' still to ship. Loading…';
      if (data.unknown) alert(data.unknown + ' of these came from the Orders file, which does not say what was bought. ' +
        'They are on the build list with a link to Etsy. Add the Order Items file to fill in the item and personalization.');
      location.hash = 'build';
      location.reload();
    }).catch(function(err){
      add.disabled = false;
      note.textContent = err.message;
    });
  });

  var clear = document.getElementById('etsyclear');
  if (clear) clear.addEventListener('click', function(){
    if (!confirm('Take every Etsy order that came from a file off this dashboard? Nothing changes on Etsy, and you can add the file again.')) return;
    clear.disabled = true;
    post('/dashboard/api/etsy/file', { action: 'clear' }).then(function(){ location.reload(); })
      .catch(function(err){ clear.disabled = false; alert(err.message); });
  });

  document.addEventListener('click', function(event){
    var done = event.target.closest && event.target.closest('.etsydone');
    if (!done) return;
    if (!confirm('Mark ' + done.getAttribute('data-what') + ' as shipped? It comes off the ship queue and the build list here. Nothing changes on Etsy.')) return;
    done.disabled = true;
    post('/dashboard/api/etsy/file', { action: 'shipped', token: done.getAttribute('data-etsy') })
      .then(function(){ location.reload(); })
      .catch(function(err){ done.disabled = false; alert(err.message); });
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

/**
 * POST /dashboard/api/etsy/file — the orders added from Etsy's CSV.
 *
 *   { action: 'add', csv }        read a file in
 *   { action: 'shipped', token }  one of them has gone out
 *   { action: 'clear' }           take them all off
 *
 * Needs only the KV namespace: this is what works before Etsy has issued a key.
 */
export async function handleEtsyFile(request, env) {
  if (!env.ETSY) {
    return json({ error: 'Etsy storage is not set up on the Worker yet (the ETSY KV namespace).' }, 503);
  }
  let body;
  try {
    const raw = await request.text();
    if (raw.length > MANUAL_CSV_LIMIT + 4096) return json({ error: 'That file is too big to be an Etsy order CSV.' }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ error: 'Bad request.' }, 400);
  }

  if (body?.action === 'add') {
    if (typeof body.csv !== 'string' || !body.csv.trim()) return json({ error: 'That file is empty.' }, 400);
    const result = await importEtsyCsv(env, body.csv);
    return result.ok ? json(result) : json({ error: result.error }, 400);
  }
  if (body?.action === 'shipped') {
    const found = await markManualShipped(env, String(body.token || ''));
    return found ? json({ ok: true }) : json({ error: 'That order is not one added from a file.' }, 404);
  }
  if (body?.action === 'clear') {
    await clearManual(env);
    return json({ ok: true });
  }
  return json({ error: 'Unknown action.' }, 400);
}

/** POST /dashboard/api/etsy/disconnect — forget the sign-in. */
export async function handleEtsyDisconnect(request, env) {
  if (!env.ETSY) return json({ error: 'Etsy storage is not set up.' }, 503);
  await disconnectEtsy(env);
  return json({ ok: true });
}
