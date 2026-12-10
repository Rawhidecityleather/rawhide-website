/**
 * Etsy orders on the dashboard — worker/etsy.js and the places it reaches.
 *
 * No Etsy key exists in the tests and none is needed: Etsy and Snipcart are
 * both stood in for by one fetch that answers from fixtures and refuses any
 * other host, so a test that reached the real internet would fail loudly.
 *
 * What is promised, in order: a receipt becomes an order every existing
 * predicate reads correctly; the sign-in keeps its secrets on the Worker and a
 * callback link works once; a token is refreshed before it runs out; Etsy
 * failing costs the Etsy rows and nothing else; and on the page an Etsy order
 * is counted, listed and dated, but never given a control that writes to
 * Snipcart.
 */

import { suite, check } from './harness.mjs';
import {
  normalizeReceipt, etsyMoney, isEtsyOrder, etsyMissing, etsyConfigured,
  startEtsyConnect, finishEtsyConnect, getEtsyOrders, disconnectEtsy,
  renderEtsyCard, etsyBannerText, EtsyError,
  parseCsv, parseVariations, ordersFromEtsyCsv, importEtsyCsv, markManualShipped, clearManual, UNKNOWN_ITEM,
  ETSY_CALLBACK_PATH, ETSY_CONNECT_PATH, ETSY_STYLES, ETSY_SCRIPT,
} from '../etsy.js';
import {
  isPaid, isCancelled, isShipped, countsAsSale, needsShipping, netRevenue, refundState, grandTotal,
} from '../snipcart.js';
import { orderShipBy } from '../lib.js';
import { itemFields } from '../slip.js';
import { analyze, renderDashboard, renderRail } from '../dashboard.js';
import { buildPieces, renderBuildCard, renderBuildSheet } from '../build-list.js';
import worker from '../index.js';

const DAY = 86400;
const nowSeconds = () => Math.floor(Date.now() / 1000);
const usd = (dollars) => ({ amount: Math.round(dollars * 100), divisor: 100, currency_code: 'USD' });
const section = (html, id) => (html.includes(`<section id="${id}"`)
  ? html.split(`<section id="${id}"`)[1].split('</section>')[0] : '');

/** A paid, unshipped radio strap, placed `daysAgo` days back. */
const receipt = (id, daysAgo = 3, extra = {}) => ({
  receipt_id: id,
  status: 'Paid',
  is_paid: true,
  is_shipped: false,
  created_timestamp: nowSeconds() - daysAgo * DAY,
  name: 'Dana Reyes',
  first_line: '12 Engine Co Rd',
  second_line: '',
  city: 'Lakeland',
  state: 'FL',
  zip: '33801',
  country_iso: 'US',
  buyer_email: 'dana@example.com',
  message_from_buyer: '',
  grandtotal: usd(107),
  total_tax_cost: usd(7),
  total_vat_cost: usd(0),
  refunds: [],
  shipments: [],
  transactions: [{
    transaction_id: id * 10,
    listing_id: 555001,
    title: 'Leather Radio Strap',
    quantity: 1,
    price: usd(95),
    is_digital: false,
    expected_ship_date: nowSeconds() + 10 * DAY,
    variations: [
      { formatted_name: 'Leather color', formatted_value: 'Black' },
      { formatted_name: 'Personalization', formatted_value: 'ENGINE 7 <b>' },
      { formatted_name: 'Empty one', formatted_value: '  ' },
    ],
  }],
  ...extra,
});

function makeKV() {
  const store = new Map();
  return {
    store,
    puts: [],
    async put(key, value, opts = {}) { this.puts.push({ key, opts }); store.set(key, value); },
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async delete(key) { store.delete(key); },
    async list() { return { keys: [...store.keys()].map((name) => ({ name })), list_complete: true }; },
  };
}

const etsyEnv = (extra = {}) => ({
  ETSY_KEYSTRING: 'keystring123',
  ETSY_SHARED_SECRET: 'shh456',
  ETSY: makeKV(),
  ...extra,
});

const connected = (env, extra = {}) => env.ETSY.put('tokens', JSON.stringify({
  accessToken: '42.live', refreshToken: '42.refresh', expiresAt: Date.now() + 3600000,
  userId: '42', shopId: '9001', shopName: 'RawhideCityLeather', ...extra,
}));

/**
 * Etsy and Snipcart, stood in for. `handlers` are tried in order with the URL
 * and the request init; the first to return something answers. Every call is
 * kept in `calls` so a test can say what was — and was not — sent.
 */
async function withNet(handlers, fn) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const u = new URL(String(input));
    calls.push({ url: u, init });
    for (const handler of handlers) {
      const answer = await handler(u, init);
      if (answer !== undefined) {
        const [status, body] = Array.isArray(answer) ? answer : [200, answer];
        return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      }
    }
    throw new Error('unexpected fetch: ' + u);
  };
  try { return { result: await fn(), calls }; } finally { globalThis.fetch = original; }
}

const snipcart = (orders = []) => (u) => {
  if (u.hostname !== 'app.snipcart.com') return undefined;
  return u.pathname === '/api/orders' ? { items: orders, totalItems: orders.length } : { items: [], totalItems: 0 };
};
const etsyReceipts = (receipts) => (u) => {
  if (u.hostname !== 'api.etsy.com' || !/\/shops\/9001\/receipts$/.test(u.pathname)) return undefined;
  const offset = Number(u.searchParams.get('offset')) || 0;
  const limit = Number(u.searchParams.get('limit')) || 100;
  return { count: receipts.length, results: receipts.slice(offset, offset + limit) };
};

export default async function run() {
  suite('etsy — a receipt as an order');

  const order = normalizeReceipt(receipt(3301));
  check('it is marked as Etsy\'s', isEtsyOrder(order) && !isEtsyOrder({ token: 'abc' }) && !isEtsyOrder(null));
  check('money is amount over divisor', etsyMoney({ amount: 4550, divisor: 100 }) === 45.5
    && etsyMoney({ amount: 12, divisor: 1 }) === 12 && etsyMoney(null) === 0 && etsyMoney({ amount: 'x' }) === 0);
  check('the total leaves out the sales tax Etsy keeps', grandTotal(order) === 100, String(grandTotal(order)));
  check('paid, standing, and owed', isPaid(order) && countsAsSale(order) && needsShipping(order)
    && !isShipped(order) && !isCancelled(order));
  check('worth what was kept', netRevenue(order) === 100);
  check('its number says where it came from', order.invoiceNumber === 'Etsy 3301' && order.token === 'etsy-3301');
  check('and opens on Etsy', order.etsyUrl === 'https://www.etsy.com/your/orders/sold?order_id=3301');
  check('the address is where the dashboard looks for it',
    order.shippingAddress.fullName === 'Dana Reyes' && order.shippingAddress.city === 'Lakeland'
    && order.shippingAddress.province === 'FL' && order.shippingAddress.postalCode === '33801');
  check('one item per line, grouped by listing',
    order.items.length === 1 && order.items[0].id === 'etsy-555001' && order.items[0].quantity === 1
    && order.items[0].totalPrice === 95);
  check('what the buyer picked rides along, blanks dropped',
    order.items[0].customFields.length === 2 && order.items[0].customFields[0].value === 'Black');
  check('Personalization is boxed like stamped text',
    itemFields(order.items[0]).critical.map((f) => f.name).join() === 'Personalization'
    && itemFields(order.items[0]).specs.map((f) => f.name).join() === 'Leather color');
  check('a website field named for a colour is still not boxed',
    itemFields({ customFields: [{ name: 'Text color', value: 'White' }] }).critical.length === 0);

  const etsyDate = new Date(receipt(1).transactions[0].expected_ship_date * 1000);
  check('ship-by is the date Etsy promised, not the website\'s six weeks',
    Math.abs(orderShipBy(order).getTime() - etsyDate.getTime()) < 2000);
  const undated = normalizeReceipt(receipt(3302, 3, {
    transactions: [{ ...receipt(1).transactions[0], expected_ship_date: null }],
  }));
  check('with no Etsy date it falls back to the lead time for a radio strap',
    Math.round((orderShipBy(undated).getTime() - Date.parse(undated.creationDate)) / 86400000) === 42);
  check('a website order still dates the way it always has',
    Math.round((orderShipBy({ creationDate: '2026-01-01T00:00:00Z', items: [{ id: 'helmet-band' }] }).getTime()
      - Date.parse('2026-01-01T00:00:00Z')) / 86400000) === 21);
  check('a ship-by that is not a date is ignored rather than trusted',
    orderShipBy({ shipBy: 'soon', creationDate: '2026-01-01T00:00:00Z', items: [{ id: 'helmet-band' }] }) instanceof Date
    && orderShipBy({ shipBy: 'soon', creationDate: '2026-01-01T00:00:00Z', items: [] }) === null);

  const shipped = normalizeReceipt(receipt(3303, 9, {
    is_shipped: true, status: 'Completed',
    shipments: [{ tracking_code: '' }, { tracking_code: ' 9400111899223197428374 ', carrier_name: 'usps' }],
  }));
  check('shipped on Etsy is shipped here', isShipped(shipped) && !needsShipping(shipped) && countsAsSale(shipped));
  check('with its tracking number', shipped.trackingNumber === '9400111899223197428374');
  check('"completed" alone counts as shipped and paid', (() => {
    const o = normalizeReceipt(receipt(1, 1, { is_shipped: false, is_paid: false, status: 'completed' }));
    return isShipped(o) && isPaid(o);
  }));

  const cancelled = normalizeReceipt(receipt(3304, 2, { status: 'Canceled' }));
  check('a cancelled order is not a sale and not owed',
    isCancelled(cancelled) && !countsAsSale(cancelled) && !needsShipping(cancelled) && netRevenue(cancelled) === 0);
  const unpaid = normalizeReceipt(receipt(3305, 1, { is_paid: false, status: 'Payment Processing' }));
  check('nor is one still waiting on payment', !isPaid(unpaid) && !needsShipping(unpaid) && netRevenue(unpaid) === 0);

  const partRefund = normalizeReceipt(receipt(3306, 4, { refunds: [{ amount: usd(20) }] }));
  check('a part refund comes off what was kept and stays owed',
    refundState(partRefund) === 'partial' && netRevenue(partRefund) === 80 && needsShipping(partRefund));
  const fullRefund = normalizeReceipt(receipt(3307, 4, { status: 'Fully Refunded', refunds: [{ amount: usd(107) }] }));
  check('a full refund is off the books and off the bench',
    refundState(fullRefund) === 'full' && netRevenue(fullRefund) === 0 && !needsShipping(fullRefund));
  check('a refund that included the tax never reads as more than the order',
    fullRefund.refundsAmount === 100);

  const mixed = normalizeReceipt(receipt(3308, 1, {
    message_from_buyer: ' Please rush ',
    is_gift: true, gift_message: 'Happy retirement',
    transactions: [
      { ...receipt(1).transactions[0], quantity: 2 },
      { transaction_id: 7, listing_id: 9, title: 'Printable care card PDF', quantity: 1, price: usd(3), is_digital: true },
    ],
  }));
  check('a digital item is left off the build', mixed.items.length === 1 && mixed.items[0].quantity === 2
    && mixed.items[0].totalPrice === 190);
  check('the buyer\'s note and the gift message become the order note',
    mixed.notes === 'Please rush\nGift: Happy retirement');

  const long = normalizeReceipt(receipt(3309, 1, {
    transactions: [{ ...receipt(1).transactions[0],
      title: 'Custom Leather Firefighter Radio Strap, Personalized Gift for Firefighters, Academy Graduation, Retirement' }],
  }));
  check('a listing title is clipped to fit a table, on a word',
    long.items[0].name.length <= 71 && long.items[0].name.endsWith('…')
    && long.items[0].name.startsWith('Custom Leather Firefighter Radio Strap'), long.items[0].name);
  check('a row with no id is skipped, not drawn blank',
    normalizeReceipt({}) === null && normalizeReceipt(null) === null);
  check('a receipt with nothing on it still makes a record', (() => {
    const bare = normalizeReceipt({ receipt_id: 1 });
    return bare.items.length === 0 && bare.grandTotal === 0 && bare.creationDate === '' && !needsShipping(bare);
  }));

  suite('etsy — what switches it on');

  check('all three are needed, and it names what is missing',
    etsyMissing({}).length === 3 && etsyMissing({ ETSY_KEYSTRING: 'a', ETSY_SHARED_SECRET: 'b' }).join() === 'the ETSY KV namespace'
    && etsyMissing(undefined).length === 3 && !etsyConfigured({}) && etsyConfigured(etsyEnv()));
  {
    const { result, calls } = await withNet([], () => getEtsyOrders({ ETSY_KEYSTRING: 'a' }));
    check('unset, it asks Etsy nothing', calls.length === 0 && result.state === 'off' && result.orders.length === 0
      && result.missing.length === 2);
  }
  {
    const { result, calls } = await withNet([], () => getEtsyOrders(etsyEnv()));
    check('set up but never signed in: still nothing asked',
      calls.length === 0 && result.state === 'disconnected' && result.orders.length === 0);
  }

  suite('etsy — signing in');

  const env = etsyEnv();
  const target = new URL(await startEtsyConnect(env, 'https://rawhidecityleather.com' + ETSY_CALLBACK_PATH));
  const state = target.searchParams.get('state');
  const pending = JSON.parse(env.ETSY.store.get('oauth:' + state));
  check('it goes to Etsy\'s sign-in', target.origin + target.pathname === 'https://www.etsy.com/oauth/connect');
  check('asking only to read', target.searchParams.get('scope') === 'transactions_r shops_r'
    && !/_w\b/.test(target.searchParams.get('scope')));
  check('with the key, the callback and an S256 challenge',
    target.searchParams.get('client_id') === 'keystring123'
    && target.searchParams.get('redirect_uri') === 'https://rawhidecityleather.com/dashboard/etsy/callback'
    && target.searchParams.get('response_type') === 'code'
    && target.searchParams.get('code_challenge_method') === 'S256'
    && /^[A-Za-z0-9_-]{43}$/.test(target.searchParams.get('code_challenge')));
  check('the verifier and the secret never leave the Worker',
    !target.href.includes(pending.verifier) && !target.href.includes('shh456'));
  {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pending.verifier));
    const expected = Buffer.from(digest).toString('base64url');
    check('and it really is the hash of the verifier', target.searchParams.get('code_challenge') === expected);
  }
  check('a sign-in left unfinished is forgotten in ten minutes',
    env.ETSY.puts[0].opts.expirationTtl === 600);

  const tokenAnswer = (u, init) => {
    if (u.href !== 'https://api.etsy.com/v3/public/oauth/token') return undefined;
    const body = new URLSearchParams(init.body);
    if (body.get('grant_type') === 'authorization_code' && body.get('code') !== 'good-code') {
      return [400, { error: 'invalid_grant', error_description: 'code has expired' }];
    }
    return { access_token: '42.fresh', refresh_token: '42.next', expires_in: 3600, token_type: 'Bearer' };
  };
  const whoAmI = (u) => {
    if (u.hostname !== 'api.etsy.com') return undefined;
    if (u.pathname === '/v3/application/users/me') return { user_id: 42, shop_id: 9001 };
    if (u.pathname === '/v3/application/shops/9001') return { shop_id: 9001, shop_name: 'RawhideCityLeather' };
    return undefined;
  };

  {
    let refused = null;
    await withNet([tokenAnswer, whoAmI], () =>
      finishEtsyConnect(env, { code: 'good-code', state: 'not-one-we-issued' }).catch((e) => { refused = e; }));
    check('a state this Worker never issued is refused before Etsy is asked anything',
      refused instanceof EtsyError && !env.ETSY.store.has('tokens'));
  }
  {
    const { result, calls } = await withNet([tokenAnswer, whoAmI], () =>
      finishEtsyConnect(env, { code: 'good-code', state }));
    const sent = new URLSearchParams(calls[0].init.body);
    check('the code is traded with the verifier, form-encoded',
      calls[0].init.method === 'POST'
      && calls[0].init.headers['content-type'] === 'application/x-www-form-urlencoded'
      && sent.get('grant_type') === 'authorization_code' && sent.get('code') === 'good-code'
      && sent.get('code_verifier') === pending.verifier && sent.get('client_id') === 'keystring123'
      && sent.get('redirect_uri') === 'https://rawhidecityleather.com/dashboard/etsy/callback');
    check('every Etsy call carries key:secret', calls.every((c) => c.init.headers['x-api-key'] === 'keystring123:shh456'));
    check('the shop is found and kept with the tokens',
      result.shopId === '9001' && result.shopName === 'RawhideCityLeather' && result.userId === '42'
      && JSON.parse(env.ETSY.store.get('tokens')).refreshToken === '42.next');
    check('the callback link is spent', !env.ETSY.store.has('oauth:' + state));
  }
  {
    let again = null;
    await withNet([tokenAnswer, whoAmI], () =>
      finishEtsyConnect(env, { code: 'good-code', state }).catch((e) => { again = e; }));
    check('and does not work a second time', again instanceof EtsyError && /expired|already used/.test(again.message));
  }
  {
    const other = etsyEnv();
    const s = new URL(await startEtsyConnect(other, 'https://rawhidecityleather.com' + ETSY_CALLBACK_PATH)).searchParams.get('state');
    let failed = null;
    await withNet([tokenAnswer, whoAmI], () =>
      finishEtsyConnect(other, { code: 'stale', state: s }).catch((e) => { failed = e; }));
    check('a code Etsy refuses leaves nothing connected, and says why',
      failed instanceof EtsyError && /code has expired/.test(failed.message) && !other.ETSY.store.has('tokens'));
  }
  {
    const shopless = etsyEnv();
    const s = new URL(await startEtsyConnect(shopless, 'https://x.test' + ETSY_CALLBACK_PATH)).searchParams.get('state');
    let failed = null;
    await withNet([tokenAnswer, (u) => (u.hostname === 'api.etsy.com' ? [404, { error: 'nope' }] : undefined)], () =>
      finishEtsyConnect(shopless, { code: 'good-code', state: s }).catch((e) => { failed = e; }));
    check('an account with no shop is not connected',
      failed instanceof EtsyError && /no shop/.test(failed.message) && !shopless.ETSY.store.has('tokens'));
  }

  suite('etsy — reading the orders');

  {
    const e = etsyEnv();
    await connected(e);
    const { result, calls } = await withNet(
      [etsyReceipts([receipt(1, 1), receipt(2, 2), { status: 'broken' }])], () => getEtsyOrders(e));
    check('a fresh token is used as it is — one call, no refresh',
      calls.length === 1 && calls[0].init.headers.Authorization === 'Bearer 42.live'
      && calls[0].init.headers['x-api-key'] === 'keystring123:shh456');
    check('it asks for the shop\'s receipts, newest first, a hundred at a time',
      calls[0].url.pathname === '/v3/application/shops/9001/receipts'
      && calls[0].url.searchParams.get('limit') === '100' && calls[0].url.searchParams.get('sort_order') === 'desc');
    check('and hands back orders, the malformed row dropped',
      result.state === 'ok' && result.orders.length === 2 && result.orders.every(isEtsyOrder)
      && result.shopName === 'RawhideCityLeather' && result.truncated === false);
  }
  {
    const e = etsyEnv();
    await connected(e);
    const many = Array.from({ length: 230 }, (_, i) => receipt(5000 + i, 1));
    const { result, calls } = await withNet([etsyReceipts(many)], () => getEtsyOrders(e));
    check('more than one page is read to the end',
      calls.length === 3 && result.orders.length === 230
      && calls.map((c) => c.url.searchParams.get('offset')).join() === '0,100,200');
  }
  {
    const e = etsyEnv();
    await connected(e);
    const huge = (u) => (u.hostname === 'api.etsy.com' ? { count: 5000, results: [receipt(1)] } : undefined);
    const { result, calls } = await withNet([huge], () => getEtsyOrders(e));
    check('a very large shop stops at ten pages and says so', calls.length === 10 && result.truncated === true);
  }
  {
    const e = etsyEnv();
    await connected(e, { expiresAt: Date.now() + 30000 });
    const { result, calls } = await withNet([tokenAnswer, etsyReceipts([receipt(1)])], () => getEtsyOrders(e));
    const sent = new URLSearchParams(calls[0].init.body);
    const kept = JSON.parse(e.ETSY.store.get('tokens'));
    check('a token about to run out is refreshed first',
      calls.length === 2 && sent.get('grant_type') === 'refresh_token' && sent.get('refresh_token') === '42.refresh'
      && calls[1].init.headers.Authorization === 'Bearer 42.fresh' && result.state === 'ok');
    check('the new pair is saved and the shop is kept',
      kept.accessToken === '42.fresh' && kept.refreshToken === '42.next' && kept.shopId === '9001'
      && kept.expiresAt > Date.now() + 3000000);
  }
  {
    const e = etsyEnv();
    await connected(e, { expiresAt: Date.now() - 1000 });
    const keepsOld = (u) => (u.href === 'https://api.etsy.com/v3/public/oauth/token'
      ? { access_token: '42.fresh', expires_in: 3600 } : undefined);
    await withNet([keepsOld, etsyReceipts([])], () => getEtsyOrders(e));
    check('a refresh that hands back no new refresh token keeps the old one',
      JSON.parse(e.ETSY.store.get('tokens')).refreshToken === '42.refresh');
  }
  {
    const e = etsyEnv();
    await connected(e, { expiresAt: Date.now() - 1000 });
    const dead = (u) => (u.href === 'https://api.etsy.com/v3/public/oauth/token'
      ? [400, { error: 'invalid_grant', error_description: 'refresh token expired' }] : undefined);
    const { result } = await withNet([dead], () => getEtsyOrders(e));
    check('a dead refresh token is an error that says to sign in again — not a throw',
      result.state === 'error' && result.reconnect === true && result.orders.length === 0
      && /refresh token expired/.test(result.error));
  }
  {
    const e = etsyEnv();
    await connected(e);
    const down = (u) => (u.hostname === 'api.etsy.com' ? [503, { error: 'try later' }] : undefined);
    const { result } = await withNet([down], () => getEtsyOrders(e));
    check('Etsy being down is an error without the sign-in-again flag',
      result.state === 'error' && result.reconnect === false && /503/.test(result.error));
    const { result: thrown } = await withNet([() => { throw new Error('socket hang up'); }], () => getEtsyOrders(e));
    check('and so is the network failing outright', thrown.state === 'error' && /socket hang up/.test(thrown.error));
    await e.ETSY.put('tokens', '{not json');
    const { result: garbled } = await withNet([], () => getEtsyOrders(e));
    check('a garbled record reads as not connected', garbled.state === 'disconnected');
  }
  {
    const e = etsyEnv();
    await connected(e);
    await disconnectEtsy(e);
    check('disconnecting forgets the sign-in', !e.ETSY.store.has('tokens'));
  }

  suite('etsy — in the numbers');

  const siteOrder = {
    token: 'tok-1042', invoiceNumber: 'RCL-1042', creationDate: new Date(Date.now() - 5 * 86400000).toISOString(),
    status: 'Processed', paymentStatus: 'Paid', currency: 'usd', grandTotal: 60, email: 'buyer@example.com',
    shippingAddress: { fullName: 'Mike Doyle', city: 'Tampa', province: 'FL' },
    items: [{ id: 'helmet-band', name: 'Helmet Band', quantity: 1, totalPrice: 60, customFields: [] }],
  };
  const etsyOrders = [receipt(3301, 3), receipt(3303, 9, { is_shipped: true, status: 'Completed' }),
    receipt(3304, 2, { status: 'Canceled' })].map(normalizeReceipt);
  const stats = analyze([siteOrder, ...etsyOrders], '30d');
  check('revenue is the website\'s and Etsy\'s together', stats.revenue === 260, String(stats.revenue));
  check('orders counts both, less the cancelled one', stats.paidCount === 3);
  check('the queue holds what is owed from either shop',
    stats.queue.map((o) => o.token).sort().join() === 'etsy-3301,tok-1042');
  check('soonest first: Etsy\'s ten days ahead of the band\'s sixteen', stats.queue[0].token === 'etsy-3301');
  check('Etsy items are in the top products', stats.products.some((p) => p.name === 'Leather Radio Strap' && p.units === 2));
  check('without Etsy the same call is the website alone', analyze([siteOrder], '30d').revenue === 60);

  suite('etsy — on the page');

  const okEtsy = { state: 'ok', orders: etsyOrders, shopName: 'RawhideCityLeather', truncated: false };
  const html = renderDashboard(stats, { etsy: okEtsy });
  const queue = section(html, 'queue');
  const orders = section(html, 'orders');
  const build = section(html, 'build');
  const card = section(html, 'etsy');
  const etsyRow = queue.split('<tr').find((r) => r.includes('Etsy 3301')) || '';
  const siteRow = queue.split('<tr').find((r) => r.includes('RCL-1042')) || '';

  check('the Etsy order is in the ship queue', etsyRow.includes('Dana Reyes') && etsyRow.includes('Lakeland, FL'));
  check('linked to Etsy, in a new tab', etsyRow.includes('href="https://www.etsy.com/your/orders/sold?order_id=3301" target="_blank" rel="noopener noreferrer"'));
  check('with a button to ship it there', etsyRow.includes('Ship on Etsy'));
  check('and nothing that writes to Snipcart: no token, tick box, tracking form, hand-delivered or email',
    !etsyRow.includes('data-token') && !etsyRow.includes('class="sel"') && !etsyRow.includes('shipform')
    && !etsyRow.includes('handbtn') && !etsyRow.includes('cmail') && !etsyRow.includes('/packing-slip'));
  check('the website order beside it keeps every one of those',
    siteRow.includes('data-token="tok-1042"') && siteRow.includes('class="sel"') && siteRow.includes('shipform')
    && siteRow.includes('handbtn') && siteRow.includes('/packing-slip?token=tok-1042'));
  check('the card counts both as waiting', queue.includes('2 paid orders waiting'));
  check('the awaiting-shipment tile too', /Awaiting shipment<\/p>\s*<p class="kpivalue">2</.test(html));

  check('all three Etsy orders are in the order list', ['Etsy 3301', 'Etsy 3303', 'Etsy 3304'].every((n) => orders.includes(n)));
  check('each says it was paid through Etsy', orders.includes('Paid &middot; Etsy'));
  check('the cancelled one starts hidden, like any cancelled order',
    /<tr data-bucket="cancelled" data-refund="none" hidden>\s*<td><a class="mono" href="https:\/\/www\.etsy\.com\/your\/orders\/sold\?order_id=3304"/.test(orders));
  check('the filter chips count them', orders.includes('Needs shipping<span class="chipnum">2</span>')
    && orders.includes('Shipped<span class="chipnum">1</span>') && orders.includes('Cancelled<span class="chipnum">1</span>'));
  check('no Etsy row in the list offers the Email button or a packing slip',
    orders.split('<tr').filter((r) => r.includes('order_id=')).every((r) => !r.includes('cmail') && !r.includes('/packing-slip')));

  check('the build list has the Etsy piece, with what to stamp boxed',
    build.includes('Leather Radio Strap') && build.includes('ENGINE 7 &lt;b&gt;') && build.includes('Etsy 3301'));
  check('and what a buyer typed cannot open a tag anywhere on the page', !html.includes('ENGINE 7 <b>'));
  const pieces = buildPieces(stats.queue);
  check('the build list dates it by Etsy\'s date, the same as the queue',
    pieces.find((p) => p.order.token === 'etsy-3301').due.getTime() === orderShipBy(etsyOrders[0]).getTime());
  check('its order number opens Etsy, not a packing slip',
    renderBuildCard(stats.queue, []).includes('order_id=3301') && !renderBuildCard(stats.queue, []).includes('packing-slip?token=etsy-'));
  const sheet = renderBuildSheet(stats.queue, []);
  check('the printed sheet lists it, with the holster box a radio strap gets',
    sheet.includes('Etsy 3301') && sheet.includes('Holster / sway strap'));

  check('the Etsy card says connected, and to which shop', card.includes('connected') && card.includes('RawhideCityLeather'));
  check('with Etsy\'s share: two sales, $200, one to ship',
    /Last 30 days<\/td>\s*<td class="num soft">2 orders<\/td>\s*<td class="num strong">\$200\.00</.test(card)
    && /Still to ship<\/td>\s*<td class="num soft">1 order</.test(card));
  check('and a way to disconnect', card.includes('id="etsyoff"'));
  check('the rail links to it', html.includes('href="#etsy"'));
  check('but only on the dashboard itself', !renderRail({ active: 'expenses' }).includes('#etsy'));
  check('no warning when Etsy read fine', !html.includes('class="banner"') && etsyBannerText(okEtsy) === '');

  const plain = renderDashboard(analyze([siteOrder], '30d'), {});
  check('a caller that passes no Etsy state gets no card, link or warning',
    !plain.includes('id="etsy"') && !plain.includes('#etsy') && !plain.includes('class="banner"'));

  const offCard = renderEtsyCard({ state: 'off', orders: [], missing: ['ETSY_KEYSTRING', 'the ETSY KV namespace'] });
  check('not set up: the card names what is missing and offers no button',
    offCard.includes('ETSY_KEYSTRING, the ETSY KV namespace') && !offCard.includes('<a class="btn"') && !offCard.includes('etsyoff'));
  const newCard = renderEtsyCard({ state: 'disconnected', orders: [] });
  check('not connected: one button, to the connect route',
    newCard.includes(`href="${ETSY_CONNECT_PATH}"`) && newCard.includes('Connect Etsy'));
  const broken = { state: 'error', orders: [], error: 'Etsy returned 401 <script>', reconnect: true };
  const brokenHtml = renderDashboard(analyze([siteOrder], '30d'), { etsy: broken });
  check('a failed read is said across the top: the numbers are the website only',
    brokenHtml.includes('<p class="banner">Etsy orders could not be read just now, so everything below is the website only.')
    && brokenHtml.includes('signed in again'));
  check('the card shows Etsy\'s own words, escaped, and the way back in',
    section(brokenHtml, 'etsy').includes('Etsy returned 401 &lt;script&gt;')
    && section(brokenHtml, 'etsy').includes('Sign in to Etsy again') && !brokenHtml.includes('401 <script>'));
  check('an outage that is not about the sign-in says to wait instead',
    etsyBannerText({ state: 'error', reconnect: false }).includes('Refresh in a minute'));
  check('the card with nothing passed draws nothing', renderEtsyCard(null) === '');

  suite('etsy — through the real Worker');

  const AUTH = 'Basic ' + Buffer.from('dev:dev').toString('base64');
  const base = {
    SNIPCART_SECRET: 'test-key-never-used', SLIP_USER: 'dev', SLIP_PASS: 'dev',
    ASSETS: { fetch: async () => new Response('asset', { status: 200 }) },
  };
  const ORIGIN = 'https://rawhidecityleather.com';
  const call = (withEnv, path, init = {}) => worker.fetch(
    new Request(ORIGIN + path, { redirect: 'manual', ...init, headers: { Authorization: AUTH, ...(init.headers || {}) } }),
    withEnv, { waitUntil() {} });

  {
    const { result, calls } = await withNet([snipcart([siteOrder])], () => call(base, '/dashboard'));
    const page = await result.text();
    check('with Etsy unset the dashboard loads and asks only Snipcart',
      result.status === 200 && calls.every((c) => c.url.hostname === 'app.snipcart.com') && page.includes('RCL-1042'));
    check('and the card says it is not set up', section(page, 'etsy').includes('not set up'));
  }
  {
    const live = { ...base, ...etsyEnv() };
    await connected(live);
    const { result } = await withNet(
      [snipcart([siteOrder]), etsyReceipts([receipt(3301, 3), receipt(3303, 9, { is_shipped: true })])],
      () => call(live, '/dashboard'));
    const page = await result.text();
    check('connected, both shops\' orders are on the one page',
      result.status === 200 && section(page, 'queue').includes('RCL-1042') && section(page, 'queue').includes('Etsy 3301')
      && section(page, 'orders').includes('Etsy 3303'));
    check('the card\'s styles and script are on the page, once each',
      page.split(ETSY_STYLES).length === 2 && page.split(ETSY_SCRIPT).length === 2);

    const { result: sheetRes } = await withNet(
      [snipcart([siteOrder]), etsyReceipts([receipt(3301, 3)])], () => call(live, '/dashboard/build-print'));
    const sheetHtml = await sheetRes.text();
    check('the printed build sheet reads Etsy too', sheetRes.status === 200 && sheetHtml.includes('Etsy 3301')
      && sheetHtml.includes('RCL-1042'));

    const down = (u) => (u.hostname === 'api.etsy.com' ? [500, { error: 'boom' }] : undefined);
    const { result: degraded } = await withNet([snipcart([siteOrder]), down], () => call(live, '/dashboard'));
    const degradedHtml = await degraded.text();
    check('Etsy down: the dashboard still loads with the website\'s orders, and says so',
      degraded.status === 200 && degradedHtml.includes('RCL-1042') && degradedHtml.includes('website only')
      && !degradedHtml.includes('Etsy 3301'));
  }
  {
    const fresh = { ...base, ...etsyEnv() };
    check('connect is behind the login', (await worker.fetch(new Request(ORIGIN + ETSY_CONNECT_PATH), fresh, { waitUntil() {} })).status === 401);
    check('and so is the callback', (await worker.fetch(new Request(ORIGIN + ETSY_CALLBACK_PATH + '?code=x&state=y'), fresh, { waitUntil() {} })).status === 401);

    const go = await call(fresh, ETSY_CONNECT_PATH);
    const where = new URL(go.headers.get('location'));
    check('connect redirects to Etsy with this site\'s callback',
      go.status === 302 && where.hostname === 'www.etsy.com'
      && where.searchParams.get('redirect_uri') === ORIGIN + ETSY_CALLBACK_PATH);

    const denied = await call(fresh, ETSY_CALLBACK_PATH + '?error=access_denied&error_description=' + encodeURIComponent('The user <denied> it'));
    const deniedHtml = await denied.text();
    check('pressing Deny on Etsy comes back as a plain page, escaped',
      denied.status === 400 && deniedHtml.includes('The user &lt;denied&gt; it') && !deniedHtml.includes('<denied>'));

    const forged = await call(fresh, ETSY_CALLBACK_PATH + '?code=good-code&state=forged');
    check('a callback with a made-up state connects nothing',
      forged.status === 400 && !fresh.ETSY.store.has('tokens'));

    const { result: back } = await withNet([tokenAnswer, whoAmI], () =>
      call(fresh, ETSY_CALLBACK_PATH + '?code=good-code&state=' + where.searchParams.get('state')));
    check('the real one connects and lands on the Etsy card',
      back.status === 302 && back.headers.get('location') === '/dashboard#etsy' && fresh.ETSY.store.has('tokens'));

    const noHeader = await call(fresh, '/dashboard/api/etsy/disconnect', { method: 'POST', body: '{}' });
    check('disconnect without the dashboard header is refused', noHeader.status === 403 && fresh.ETSY.store.has('tokens'));
    const gone = await call(fresh, '/dashboard/api/etsy/disconnect', {
      method: 'POST', body: '{}', headers: { 'x-rawhide-dashboard': '1', 'content-type': 'application/json' },
    });
    check('with it, the sign-in is forgotten', gone.status === 200 && !fresh.ETSY.store.has('tokens'));

    const unset = await call(base, ETSY_CONNECT_PATH);
    check('connect with Etsy unset says what is missing instead of redirecting',
      unset.status === 503 && (await unset.text()).includes('ETSY_KEYSTRING'));
  }

  suite('etsy — orders from a file');

  const HEAD = 'Sale Date,Item Name,Buyer,Quantity,Price,Coupon Code,Coupon Details,Discount Amount,Shipping Discount,' +
    'Order Shipping,Order Sales Tax,Item Total,Currency,Transaction ID,Listing ID,Date Paid,Date Shipped,Ship Name,' +
    'Ship Address1,Ship Address2,Ship City,Ship State,Ship Zipcode,Ship Country,Order ID,Variations,Order Type,' +
    'Listings Type,Payment Type,InPerson Discount,InPerson Location,VAT Paid by Buyer,SKU';
  const line = (o) => [o.date || '12/08/26', o.item || 'Leather Radio Strap', 'dana_r', o.qty || 1, o.price || '95.00', '', '',
    o.discount || '0.00', '0.00', o.ship ?? '6.00', '7.07', o.total || '95.00', 'USD', o.tx || '4001', o.listing || '555001',
    '12/08/26', o.shipped || '', o.name || 'Dana Reyes', '12 Engine Co Rd', '', 'Lakeland', 'FL', '33801', 'United States',
    o.id, o.variations || '', 'online', 'listing', 'online_cc', '', '', '', '']
    .map((c) => (/[",\n]/.test(String(c)) ? '"' + String(c).replace(/"/g, '""') + '"' : String(c))).join(',');
  const csv = '﻿' + [HEAD,
    line({ id: '3311000001', variations: 'Leather color:Black,Personalization:ENGINE 7, B shift &quot;Doc&quot; <b>' }),
    line({ id: '3311000001', item: 'Helmet Band', price: '40.00', total: '36.00', discount: '4.00', tx: '4002', listing: '555002', qty: 1 }),
    line({ id: '3311000002', date: '11/20/26', shipped: '11/28/26', name: 'Sam "Smoke" Ortiz', variations: 'Personalization:Not requested on this item.' }),
    line({ id: '3311000003', item: 'Glove Strap, firefighter', qty: 2, price: '18.00', total: '36.00', ship: '0.00' }),
    '', ',,,',
  ].join('\r\n');

  check('a CSV reads quoted commas, doubled quotes and line breaks',
    JSON.stringify(parseCsv('a,"b,1","c ""q"""\r\n"line\none",2,\n\n')) === '[["a","b,1","c \\"q\\""],["line\\none","2",""]]');
  check('variations split only where a new name starts', (() => {
    const v = parseVariations('Leather color:Black,Personalization:ENGINE 7, B shift,Size:Large');
    return v.length === 3 && v[1].name === 'Personalization' && v[1].value === 'ENGINE 7, B shift' && v[2].value === 'Large';
  }));
  check('an empty Personalization box is dropped',
    parseVariations('Personalization:Not requested on this item.').length === 0 && parseVariations('').length === 0);

  const fromFile = ordersFromEtsyCsv(csv);
  const one = fromFile.orders.find((o) => o.token === 'etsy-3311000001');
  const two = fromFile.orders.find((o) => o.token === 'etsy-3311000002');
  const three = fromFile.orders.find((o) => o.token === 'etsy-3311000003');
  check('rows are gathered into one order per Order ID', fromFile.problem === '' && fromFile.orders.length === 3
    && one.items.length === 2 && one.items[1].name === 'Helmet Band');
  check('they are Etsy orders, marked as hand-added', fromFile.orders.every((o) => isEtsyOrder(o) && o.manual === true)
    && one.invoiceNumber === 'Etsy 3311000001' && one.etsyUrl.endsWith('order_id=3311000001'));
  check('the total is the items plus shipping once, tax left out', one.grandTotal === 137, String(one.grandTotal));
  check('an unshipped order is owed; one with a ship date is not',
    needsShipping(one) && countsAsSale(one) && isShipped(two) && !needsShipping(two) && countsAsSale(two));
  check('the sale date is read month first', one.creationDate.startsWith('2026-12-08') && two.creationDate.startsWith('2026-11-20'));
  check('with no date from Etsy, ship-by is the website\'s lead time from the sale date',
    Math.round((orderShipBy(one).getTime() - Date.parse(one.creationDate)) / 86400000) === 42);
  check('what the buyer typed is unescaped once and boxed',
    itemFields(one.items[0]).critical[0].value === 'ENGINE 7, B shift "Doc" <b>'
    && itemFields(one.items[0]).specs[0].value === 'Black');
  check('name, town and quantity come across', one.shippingAddress.fullName === 'Dana Reyes'
    && one.shippingAddress.city === 'Lakeland' && one.shippingAddress.province === 'FL'
    && two.shippingAddress.fullName === 'Sam "Smoke" Ortiz' && three.items[0].quantity === 2
    && three.items[0].name === 'Glove Strap, firefighter' && three.grandTotal === 36);
  check('a file that is not one of Etsy\'s is refused with what to pick instead',
    ordersFromEtsyCsv('Sale Date,Full Name\n12/08/26,Dana').orders.length === 0
    && /Order Items/.test(ordersFromEtsyCsv('Sale Date,Full Name\n12/08/26,Dana').problem)
    && /no orders/.test(ordersFromEtsyCsv(HEAD).problem) && /no orders/.test(ordersFromEtsyCsv('').problem));

  // The other download on the same Etsy page: "Orders". One row an order, and
  // no column saying what was bought.
  const SUMMARY_HEAD = '"Sale Date","Order ID","Buyer User ID","Full Name","First Name","Last Name","Number of Items",' +
    '"Payment Method","Date Shipped","Street 1","Street 2","Ship City","Ship State","Ship Zipcode","Ship Country",Currency,' +
    '"Order Value","Coupon Code","Coupon Details","Discount Amount","Shipping Discount",Shipping,"Sales Tax","Order Total",' +
    'Status,"Card Processing Fees","Order Net","Adjusted Order Total","Adjusted Card Processing Fees",' +
    '"Adjusted Net Order Amount",Buyer,"Order Type","Payment Type","InPerson Discount","InPerson Location",SKU';
  const summaryCsv = [SUMMARY_HEAD,
    '12/07/26,3311000001,abc,"Dana Reyes",Dana,Reyes,1,"Credit Card",,"12 Engine Co Rd",,Lakeland,FL,33801,"United States",USD,90.00,,,0.00,0.00,0.00,0.00,90.00,,2.95,87.05,0.00,0.00,0.00,"Dana Reyes",online,online_cc,,,',
    '10/30/26,3311000005,,"Kit <Drink>",Kit,Drink,2,"Credit Card",,"1 County Rd X",Apt 2,"Glenwood City",WI,54013,"United States",USD,185.00,SALE,"% off",37.00,0.00,5.00,0,163.00,,4.93,143.07,0.00,0.00,0.00,"Kit",online,online_cc,,,',
    '07/15/26,3311000006,jy,"James Boy",James,Boy,1,"Credit Card",07/21/26,"47 Rose ave",,Buffalo,NY,14216,"United States",USD,30.00,X,"% off",4.50,0.00,8.75,0,37.25,,1.37,32.88,0.00,0.00,0.00,"James Boy",online,online_cc,,,"chin strap"',
    '',
  ].join('\n');
  const summary = ordersFromEtsyCsv(summaryCsv);
  const sOpen = summary.orders.find((o) => o.token === 'etsy-3311000005');
  const sDone = summary.orders.find((o) => o.token === 'etsy-3311000006');
  check('the Orders file is read too: one order a row', summary.problem === '' && summary.orders.length === 3
    && summary.orders.every((o) => isEtsyOrder(o) && o.manual && o.itemsUnknown === true));
  check('unshipped rows are owed, shipped ones are not',
    needsShipping(sOpen) && !needsShipping(sDone) && isShipped(sDone) && countsAsSale(sDone));
  check('the total is value less discount plus shipping, tax left out',
    sOpen.grandTotal === 153 && sDone.grandTotal === 34.25, sOpen.grandTotal + ' ' + sDone.grandTotal);
  check('name, street and town come from its own column names',
    sOpen.shippingAddress.fullName === 'Kit <Drink>' && sOpen.shippingAddress.address1 === '1 County Rd X'
    && sOpen.shippingAddress.address2 === 'Apt 2' && sOpen.shippingAddress.city === 'Glenwood City'
    && sOpen.shippingAddress.province === 'WI');
  check('the item is a stand-in that says so, with the count the file gives',
    sOpen.items.length === 1 && sOpen.items[0].name === UNKNOWN_ITEM && sOpen.items[0].quantity === 2
    && /Open the order on Etsy/.test(sOpen.notes));
  check('a SKU, when there is one, names the item', sDone.items[0].name === 'chin strap');
  check('and the order still opens on Etsy', sOpen.etsyUrl.endsWith('order_id=3311000005'));
  check('headers match whatever their case or spacing', ordersFromEtsyCsv(' order id , ITEM NAME \n77,Belt').orders[0].token === 'etsy-77');

  {
    const e = { ETSY: makeKV() };
    const first = await importEtsyCsv(e, csv);
    check('a file is kept: three new, two still to ship', first.ok && first.added === 3 && first.updated === 0 && first.open === 2);
    const { result, calls } = await withNet([], () => getEtsyOrders(e));
    check('they come out with no key and no call to Etsy',
      calls.length === 0 && result.state === 'off' && result.orders.length === 3 && result.manualCount === 3
      && result.manualReady === true && Boolean(result.manualAt));

    check('one marked shipped here leaves the queue', await markManualShipped(e, 'etsy-3311000001') === true
      && (await getEtsyOrders(e)).orders.filter(needsShipping).map((o) => o.token).join() === 'etsy-3311000003');
    check('an order that is not there cannot be marked', await markManualShipped(e, 'etsy-nope') === false);
    const again = await importEtsyCsv(e, csv);
    const after = (await getEtsyOrders(e)).orders;
    check('the same file again updates and adds nothing', again.added === 0 && again.updated === 3 && after.length === 3);
    check('and does not put the shipped one back on the bench',
      !needsShipping(after.find((o) => o.token === 'etsy-3311000001')) && again.open === 1);
    const later = await importEtsyCsv(e, [HEAD, line({ id: '3311000003', item: 'Glove Strap', qty: 2, total: '36.00', ship: '0.00', shipped: '12/10/26' }),
      line({ id: '3311000009' })].join('\n'));
    const merged = (await getEtsyOrders(e)).orders;
    check('a newer file ships what it says shipped, adds what is new, and keeps the rest',
      later.added === 1 && later.updated === 1 && merged.length === 4
      && isShipped(merged.find((o) => o.token === 'etsy-3311000003'))
      && merged.some((o) => o.token === 'etsy-3311000002'));
    const bad = await importEtsyCsv(e, 'not,a,real\nfile,at,all');
    check('a file that is not Etsy\'s changes nothing', bad.ok === false && (await getEtsyOrders(e)).orders.length === 4);

    // Connected as well: Etsy's own copy of an order replaces the file's.
    const both = { ...etsyEnv(), ETSY: e.ETSY };
    await connected(both);
    const { result: mixedResult } = await withNet(
      [etsyReceipts([receipt(3311000009, 1, { is_shipped: true }), receipt(3399, 1)])], () => getEtsyOrders(both));
    const dupe = mixedResult.orders.filter((o) => o.token === 'etsy-3311000009');
    check('live and from a file together: no order twice, and Etsy\'s copy wins',
      mixedResult.state === 'ok' && dupe.length === 1 && !dupe[0].manual && isShipped(dupe[0])
      && mixedResult.orders.length === 5 && mixedResult.manualCount === 3);

    await clearManual(e);
    check('removing them all leaves none', (await getEtsyOrders(e)).orders.length === 0);

    // The Orders file first, narrowed to what is still to ship; then the
    // Order Items file fills in what to build; then Orders again changes nothing.
    const openOnly = await importEtsyCsv(e, summaryCsv, { only: needsShipping });
    check('narrowed to the unshipped: two of the three, both waiting on their items',
      openOnly.added === 2 && openOnly.open === 2 && openOnly.unknown === 2
      && (await getEtsyOrders(e)).orders.every(needsShipping));
    const filled = await importEtsyCsv(e, csv);
    const dana = (await getEtsyOrders(e)).orders.find((o) => o.token === 'etsy-3311000001');
    check('the Order Items file then replaces the stand-in with the real lines',
      filled.updated === 1 && dana.items.length === 2 && dana.items[0].name === 'Leather Radio Strap'
      && !dana.itemsUnknown && dana.notes === '');
    const back = await importEtsyCsv(e, summaryCsv);
    const danaAfter = (await getEtsyOrders(e)).orders.find((o) => o.token === 'etsy-3311000001');
    check('and the Orders file coming in after does not put the stand-in back',
      danaAfter.items.length === 2 && danaAfter.items[0].name === 'Leather Radio Strap' && !danaAfter.itemsUnknown
      && danaAfter.grandTotal === 137 && back.unknown === 2);
    const unknownHtml = renderDashboard(analyze((await getEtsyOrders(e)).orders, 'all'), {});
    check('a stand-in order is on the build list with the note saying where to look, escaped',
      section(unknownHtml, 'build').includes('Etsy order (item not in the file)')
      && section(unknownHtml, 'build').includes('Open the order on Etsy')
      && section(unknownHtml, 'queue').includes('Kit &lt;Drink&gt;') && !unknownHtml.includes('Kit <Drink>'));
    await clearManual(e);
    await e.ETSY.put('manual', '{broken');
    check('a garbled record reads as none rather than failing', (await getEtsyOrders(e)).orders.length === 0);
  }

  {
    const fileStats = analyze([siteOrder, ...fromFile.orders], 'all');
    const fileEtsy = { state: 'off', orders: fromFile.orders, missing: ['ETSY_KEYSTRING', 'ETSY_SHARED_SECRET'],
      manualReady: true, manualCount: 3, manualAt: new Date().toISOString() };
    const fileHtml = renderDashboard(fileStats, { etsy: fileEtsy });
    const fileQueue = section(fileHtml, 'queue');
    const fileRow = fileQueue.split('<tr').find((r) => r.includes('Etsy 3311000001')) || '';
    const fileCard = section(fileHtml, 'etsy');
    check('a hand-added order is on the build list with its stamp text boxed, escaped',
      section(fileHtml, 'build').includes('ENGINE 7, B shift &quot;Doc&quot; &lt;b&gt;') && !fileHtml.includes('"Doc" <b>'));
    check('and on the printed sheet', renderBuildSheet(fileStats.queue, []).includes('Etsy 3311000001'));
    check('its queue row has the take-off button, and still nothing that writes to Snipcart',
      fileRow.includes('class="btn tiny ghost etsydone" data-etsy="etsy-3311000001"') && fileRow.includes('Ship on Etsy')
      && !fileRow.includes('data-token') && !fileRow.includes('shipform') && !fileRow.includes('class="sel"'));
    check('a live Etsy row has no take-off button', !queue.includes('etsydone'));
    check('the card offers the file picker and says how many came from one',
      fileCard.includes('id="etsycsv"') && fileCard.includes('id="etsyadd"') && fileCard.includes('<strong>3</strong> Etsy orders')
      && fileCard.includes('id="etsyclear"') && fileCard.includes('from a file'));
    check('with Etsy\'s share of the numbers', /All time<\/td>\s*<td class="num soft">3 orders/.test(fileCard));
    check('without the storage there is no picker to offer',
      !renderEtsyCard({ state: 'off', orders: [], missing: ['the ETSY KV namespace'], manualReady: false }).includes('etsycsv'));
    check('connected with nothing from a file: no picker either',
      !renderEtsyCard({ ...okEtsy, manualReady: true, manualCount: 0 }).includes('etsycsv')
      && !renderEtsyCard({ ...okEtsy, manualReady: true, manualCount: 0 }).includes('etsyclear'));
    check('not connected yet: both the Connect button and the picker',
      renderEtsyCard({ state: 'disconnected', orders: [], manualReady: true, manualCount: 0 }).includes('etsycsv')
      && renderEtsyCard({ state: 'disconnected', orders: [], manualReady: true, manualCount: 0 }).includes('Connect Etsy'));
    check('a failed live read with file orders says those are what is showing',
      etsyBannerText({ state: 'error', manualCount: 2 }).includes('only the ones added from a file'));
  }

  {
    const kvOnly = { ...base, ETSY: makeKV() };
    const DASH = { 'x-rawhide-dashboard': '1', 'content-type': 'application/json' };
    const send = (body, headers = DASH) => call(kvOnly, '/dashboard/api/etsy/file', { method: 'POST', body: JSON.stringify(body), headers });

    check('the file route is behind the login', (await worker.fetch(new Request(ORIGIN + '/dashboard/api/etsy/file',
      { method: 'POST', body: '{}' }), kvOnly, { waitUntil() {} })).status === 401);
    check('and refuses a post without the dashboard header', (await send({ action: 'add', csv }, {})).status === 403);
    const addRes = await send({ action: 'add', csv });
    const addBody = await addRes.json();
    check('adding a file through the Worker', addRes.status === 200 && addBody.added === 3 && addBody.open === 2);
    check('a file that is not Etsy\'s is a 400 with the reason',
      (await send({ action: 'add', csv: 'a,b\n1,2' })).status === 400 && (await send({ action: 'add', csv: '' })).status === 400);
    check('an unknown action is refused', (await send({ action: 'drop-table' })).status === 400);

    const { result: pageRes, calls } = await withNet([snipcart([siteOrder])], () => call(kvOnly, '/dashboard'));
    const livePage = await pageRes.text();
    check('the dashboard then shows them with no Etsy key at all, asking Etsy nothing',
      pageRes.status === 200 && section(livePage, 'build').includes('Etsy 3311000001')
      && section(livePage, 'queue').includes('Etsy 3311000003') && calls.every((c) => c.url.hostname === 'app.snipcart.com'));
    const { result: printRes } = await withNet([snipcart([siteOrder])], () => call(kvOnly, '/dashboard/build-print'));
    check('and so does the printed build sheet', (await printRes.text()).includes('Etsy 3311000001'));

    check('marking one shipped through the Worker', (await send({ action: 'shipped', token: 'etsy-3311000001' })).status === 200
      && (await send({ action: 'shipped', token: 'etsy-0' })).status === 404);
    check('clearing through the Worker', (await send({ action: 'clear' })).status === 200 && !kvOnly.ETSY.store.has('manual'));
    check('with no storage bound the route says so', (await call(base, '/dashboard/api/etsy/file',
      { method: 'POST', body: '{"action":"clear"}', headers: DASH })).status === 503);
  }
}
