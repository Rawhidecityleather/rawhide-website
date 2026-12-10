/**
 * Rawhide City Leather — order dashboard and packing slips.
 *
 * Static assets are served before this Worker runs, except for the paths listed
 * under `run_worker_first` in wrangler.jsonc. Everything else falls through to
 * the asset router, which applies the 404 page.
 *
 * Routes
 *   GET  /product-page/…             301 to the new product page. Old Wix URLs.
 *   GET  /dashboard                  orders, revenue, ship queue, quotes
 *   POST /dashboard/pirate-ship.csv  address spreadsheet for the selected orders
 *   POST /dashboard/api/ship         one order: save tracking, mark shipped
 *   POST /dashboard/api/hand-delivered   one order: handed over in person, mark Delivered
 *   POST /dashboard/api/hand-delivered/undo   put a mistaken one back on the queue
 *   POST /dashboard/api/hand-delivered-test   mail the hand-delivered thank-you to the shop inbox
 *   POST /dashboard/api/ship-batch   paste Pirate Ship's list, ship them all
 *   POST /dashboard/api/ship-test    mail the shipped email to the shop inbox
 *   POST /dashboard/api/customer-mail   one note to one customer, from their order's row
 *   POST /dashboard/api/customer-mail-test   the same note, to the shop inbox, to see how it lands
 *   POST /dashboard/api/quote        build a custom-job quote, get a link
 *   POST /dashboard/api/quote/void   kill a quote link
 *   POST /dashboard/api/quote/paid   stamp a cash quote collected
 *   POST /dashboard/api/quote/handed-over   take a paid cash job off the queue
 *   POST /dashboard/api/quote/refund   record money handed back on a cash job
 *   POST /dashboard/api/quote/refund-undo   take back the last refund recorded
 *   GET  /dashboard/quote-print?id=… printable quote / cash invoice
 *   GET  /dashboard/build-print      the build list on paper, with the boxes to tick
 *   POST /dashboard/api/promo        save the sale banner, push the rule to Snipcart
 *   GET  /api/promo                  PUBLIC. The live sale, for the cart script.
 *   GET  /dashboard/expenses         the receipt ledger for one year
 *   POST /dashboard/api/receipt      upload a receipt photo, get a draft row
 *   POST /dashboard/api/expense      save one ledger row
 *   POST /dashboard/api/expense/delete   drop a row and its photo
 *   GET  /dashboard/expenses.csv     the year's receipts as a spreadsheet
 *   GET  /dashboard/expenses/report  the printable year-end packet
 *   POST /dashboard/api/todo         the LWFD to-do list: add, tick, remove, email settings
 *   POST /dashboard/api/todo/send    email the open list now
 *   POST /dashboard/api/alerts/push-test   one test push to the shop's phone
 *   POST /dashboard/api/alerts/mail-test   one test email, says who carried it
 *   GET  /dashboard/etsy/connect     send the shop to Etsy to sign in (read-only)
 *   GET  /dashboard/etsy/callback    Etsy sends it back here with the sign-in
 *   POST /dashboard/api/etsy/disconnect   forget the Etsy sign-in
 *   POST /dashboard/api/etsy/file    Etsy orders from its CSV: add, mark shipped, clear
 *   POST /dashboard/hooks/snipcart   webhook: tracking -> Shipped, paid -> quote
 *   GET  /packing-slip?token=…       printable slip / build sheet
 *   GET  /logo/<key>                 customer artwork for a custom stamp
 *   GET  /receipt/<key>              a stored receipt photo
 *   POST /api/logo-upload            PUBLIC. Artwork upload from a product page.
 *   POST /api/inquiry                PUBLIC. Contact-form inquiry, emailed to the shop.
 *   GET  /quote/…                    PUBLIC. The crew's quote page.
 *   GET  /account                    PUBLIC. Customer accounts: sign in, orders,
 *                                    tracking, cards on file, codes. The page is
 *                                    account.html; everything it shows comes from
 *                                    /api/account/*. See worker/accounts.js.
 *   GET  /pay?with=card              PUBLIC. Checkout with a saved card. See
 *                                    worker/account-cards.js.
 *
 * Email
 *   the private filing address — a forwarded receipt becomes a row on the
 *   expenses page. See worker/email-in.js.
 *   TRACKING_INBOX — Pirate Ship's BCC on a tracking email ships the order it
 *   belongs to. See worker/tracking-in.js.
 *
 * Cron
 *   hourly — abandoned cart recovery, step 3. See worker/recovery.js.
 *   hourly — the sale banner's Snipcart rule goes up on its start date and
 *            comes down after its end date. See worker/promo-sync.js.
 *   hourly — today's account birthdays get their code, from 9am Eastern. See
 *            worker/account-coupons.js.
 *
 * Secrets (set with `wrangler secret put NAME`):
 *   SNIPCART_SECRET — Snipcart secret API key. Reads and updates orders, never
 *                     ships to the browser.
 *   SLIP_USER       — username for the browser login prompt
 *   SLIP_PASS       — password for the browser login prompt
 *   ETSY_KEYSTRING, ETSY_SHARED_SECRET — optional. The Etsy app's key, so the
 *                     dashboard can read Etsy's orders beside the website's.
 *                     Also needs the ETSY KV namespace. See worker/etsy.js.
 *   RESEND_API_KEY  — all of the site's own email goes through Resend first.
 *                     See worker/mailer.js.
 *   BREVO_KEY       — the backup when Resend refuses a message. See
 *                     worker/mailer.js for why Brevo.
 *   PUSHOVER_TOKEN, PUSHOVER_USER — new orders and inquiries push to the
 *                     shop's phone. See worker/pushover.js.
 *   RECOVERY_FROM   — from address for recovery email, on the
 *                     rawhidecityleather.com domain authenticated in Brevo.
 *   RECOVERY_POSTAL_ADDRESS — footer mailing address. CAN-SPAM. A PO box is fine.
 *   RECOVERY_BACKFILL_TOKENS — optional and normally UNSET. Comma-separated cart
 *                     tokens to reach regardless of age, for one run. A
 *                     secret and not a constant because this repo is public and
 *                     a cart token restores that customer's cart. Delete it
 *                     again once the run has fired. See worker/recovery.js.
 *
 * Bindings:
 *   QUOTES   — KV namespace holding custom-job quotes. See the README.
 *   RECOVERY — KV namespace recording which carts have had a recovery email.
 *   EXPENSES — KV namespace holding the receipt ledger. See the README.
 *   PROMO    — KV namespace holding the sale banner. See worker/promo.js.
 *   LOGOS    — R2 bucket holding customer artwork uploads. See the README.
 *   RECEIPTS — R2 bucket holding receipt photos.
 *   ACCOUNTS — KV namespace holding customer accounts. See worker/accounts.js.
 *   AI       — Workers AI, used to read a receipt photo. Optional: without it
 *              uploads still store and the row gets filled in by hand.
 */

import { esc, json, notice, page } from './lib.js';
import {
  getAllOrders, getOrder, getOrders, putJson, validateRequestToken,
  isCancelled, isShipped, trackingUrlFor,
} from './snipcart.js';
import { renderSlip, SLIP_STYLES, SLIP_SCRIPT } from './slip.js';
import { renderQuoteSheet, QUOTE_SHEET_STYLES } from './quote-sheet.js';
import {
  analyze, renderDashboard, cashJobsWaiting, DEFAULT_RANGE, DASHBOARD_STYLES, DASHBOARD_SCRIPT,
} from './dashboard.js';
import {
  loadBuildQuotes, renderBuildSheet, BUILD_STYLES, BUILD_SCRIPT, BUILD_SHEET_STYLES, BUILD_PRINT_PATH,
} from './build-list.js';
import { pirateShipCsv, parseTrackingPaste } from './pirateship.js';
import { handleLogoUpload, handleLogoFetch } from './uploads.js';
import { runRecovery } from './recovery.js';
import { handleInquiry } from './inquiry.js';
import { sendPurchase } from './meta-capi.js';
import {
  handleMethods as handleWalletMethods, handlePayPage as handleWalletPage, handleIntent as handleWalletIntent,
  handleConfirm as handleWalletConfirm, handleReturn as handleWalletReturn, handleRefund as handleWalletRefund,
  handleAppleAssociation,
} from './wallet.js';
import {
  buildQuote, putQuote, getQuote, listQuotes, voidQuote, markQuotePaid,
  renderQuotePage, quoteStatus, isQuoteId, QuoteError, QUOTE_ITEM_PREFIX,
  markQuoteCashPaid, markQuoteHandedOver, isPaidCashJob, refundCashQuote,
  undoCashRefund,
} from './quote.js';
import { storeUpload, handleReceiptFetch, deleteReceipt } from './receipts.js';
import {
  buildExpense, applyEdit, putExpense, getExpense, deleteExpense, listExpenses,
  forYear, totals, yearsPresent, expensesCsv, isExpenseId, ExpenseError,
  renderExpensesPage, renderExpenseReport, EXPENSE_STYLES, REPORT_STYLES,
  EXPENSES_SCRIPT,
} from './expenses.js';
import { handleEmail, readRaw, MAX_EMAIL_BYTES } from './email-in.js';
import { sendShippedEmail, sendTestShippedEmail } from './shipped-mail.js';
import { sendDeliveredEmail, sendTestDeliveredEmail } from './delivered-mail.js';
import {
  getEtsyOrders, handleEtsyConnect, handleEtsyCallback, handleEtsyDisconnect, handleEtsyFile,
  ETSY_CONNECT_PATH, ETSY_CALLBACK_PATH, ETSY_STYLES, ETSY_SCRIPT,
} from './etsy.js';
import {
  sendCustomerEmail, sendTestCustomerEmail, checkDraft, CUSTOMER_MAIL_STYLES, CUSTOMER_MAIL_SCRIPT,
} from './customer-mail.js';
import { isTrackingAddress, handleTrackingEmail } from './tracking-in.js';
import {
  buildPromo, putPromo, getPromo, publicPromo, promoState, bannerText,
  stateSentence, snipcartSentence, quoteDiscountRate, withPromoBanner,
  PromoError, PROMO_STYLES, promoScript,
} from './promo.js';
import { syncPromo, fetchRule } from './promo-sync.js';
import {
  recoveryStats, handleRecoverySend, RECOVERY_STYLES, RECOVERY_SCRIPT,
} from './recovery-card.js';
import {
  recentCoupons, handleCouponCreate, COUPON_STYLES, COUPON_SCRIPT,
} from './coupon.js';
import {
  getTodos, handleTodoChange, handleTodoSendNow, runTodoMail, TODO_STYLES, TODO_SCRIPT,
} from './todo.js';
import { mailerConfigured } from './mailer.js';
import { push, orderPush } from './pushover.js';
import {
  alertsState, handlePushTest, handleMailTest, ALERTS_STYLES, ALERTS_SCRIPT,
} from './alerts-card.js';
import { handlePhotoUpload, handlePhotoFetch } from './photos.js';
import {
  withCatalog, getCatalog, customProductPage, extraSaleProducts,
} from './catalog.js';
import { withSaleOptions } from './sale-options.js';
import {
  renderProductsPage, productsScript, readBuiltIn, handleProductSave, PRODUCTS_STYLES,
} from './products-page.js';
import {
  handleCustomSave, handleCustomDelete, customScript, CUSTOM_STYLES,
} from './custom-product-page.js';
import { routeAccount, withAccountLinks } from './accounts.js';
import {
  routeCards, savedCardOffer, handleSavedCardPage, handleSavedIntent,
} from './account-cards.js';
import { runBirthdays } from './account-coupons.js';

export default {
  /**
   * Receipts forwarded to the shop's private filing address. Cloudflare Email
   * Routing points that one address here instead of at the inbox; every other
   * address on the domain still forwards to Gmail untouched.
   *
   * handleEmail never throws — a thrown error bounces the message back to the
   * sender, and a receipt the shop forwarded is not something to bounce.
   */
  async email(message, env) {
    // Two addresses arrive on one handler. The tracking inbox is Pirate Ship's
    // BCC on every label it emails out, and it must not reach the receipt path
    // — a tracking email filed as a receipt books postage the shop never paid.
    if (isTrackingAddress(message, env)) {
      let report = { shipped: false, why: 'crashed' };
      try {
        report = await handleTrackingEmail(message, env, readRaw, MAX_EMAIL_BYTES);
      } catch (err) {
        console.error('tracking email failed', err?.message || err);
      }

      // Forwarded whatever happened, so an unmatched shipment is still
      // something the shop sees and can ship by hand from the paste box.
      if (env.RECEIPT_FORWARD_TO) {
        try {
          await message.forward(env.RECEIPT_FORWARD_TO);
        } catch (err) {
          console.error('tracking email not forwarded', err?.message || err);
        }
      }

      console.log('tracking email', JSON.stringify(report));
      return;
    }

    await handleEmail(message, env);
  },

  /**
   * Abandoned cart recovery. Runs hourly rather than once a day so a cart
   * crossing the 24 hour line waits at most an hour, instead of landing at
   * whatever time of day the daily run happens to fire.
   *
   * runRecovery never throws for a single bad cart — it reports per-cart
   * status — so anything caught here is a whole-run failure worth logging.
   */
  async scheduled(event, env, ctx) {
    // The sale banner's rule. Cheap when nothing is due: one KV read, and no
    // Snipcart call unless the sale has crossed a date since the last run.
    ctx.waitUntil(
      getPromo(env)
        .then((promo) => syncPromo(env, promo))
        .then((report) => {
          if (report.changed) console.log('sale rule', JSON.stringify(report.snipcart || {}));
        })
        .catch((err) => {
          console.error('sale rule sync failed', err?.message || err);
        })
    );

    // The LWFD to-do email. One KV read an hour; a send only at the hour on
    // the card, once a day, and only while something is open. See worker/todo.js.
    ctx.waitUntil(
      runTodoMail(env)
        .then((report) => {
          if (report.sent || report.why === 'send-failed') {
            console.log('todo email', JSON.stringify(report));
          }
        })
        .catch((err) => {
          console.error('todo email failed', err?.message || err);
        })
    );

    ctx.waitUntil(
      runBirthdays(env)
        .then((report) => {
          if (report.minted || report.emailed || report.failed) {
            console.log('account birthdays', JSON.stringify(report));
          }
        })
        .catch((err) => {
          console.error('account birthdays failed', err?.message || err);
        })
    );

    ctx.waitUntil(
      runRecovery(env)
        .then((report) => {
          console.log('cart recovery', JSON.stringify(report.counts || {}),
            `scanned=${report.scanned} due=${report.due}`,
            'reasons=' + JSON.stringify(report.reasons || {}),
            'ages=' + JSON.stringify(report.ageSpread || {}),
            report.skipped ? `skipped=${report.skipped}` : '');
        })
        .catch((err) => {
          console.error('cart recovery failed', err?.message || err);
        })
    );
  },

  async fetch(request, env) {
    const url = new URL(request.url);

    // Google's ownership check for Search Console fetches /google<token>.html
    // at exactly that address and treats any redirect as a failure. Two
    // redirects below would fail it — the www → apex 301, and the asset
    // router's own .html → extensionless 307 — so these files are answered
    // here, as they are, on either host, before anything can send them on.
    if (isVerificationFile(url.pathname)) {
      return verificationFile(url, env);
    }

    // Both normalisations below write into one URL and issue one redirect. An
    // old Wix URL on the www host needs both, and that combination is exactly
    // where Google holds the radio strap rankings — doing it in two hops would
    // put an extra redirect on the site's most valuable inbound links.
    const canonical = new URL(url);

    // www and the apex both answer 200 and serve the whole shop, so Google
    // holds two copies of every page. The <link rel="canonical"> tag points at
    // the apex, but a canonical is a hint — this is what actually collapses
    // them.
    if (canonical.hostname.startsWith('www.')) {
      canonical.hostname = canonical.hostname.slice('www.'.length);
    }

    const path = canonical.pathname.replace(/\/+$/, '') || '/';

    // The Worker also answers on its workers.dev address, which Cloudflare
    // Access on rawhidecityleather.com does not cover. Anything behind the
    // login is sent to the real domain, so the only way in is through Access.
    // The Snipcart webhook stays where Snipcart calls it.
    if (canonical.hostname.endsWith('.workers.dev') && isBehindLogin(path)) {
      canonical.hostname = SITE_HOST;
      canonical.port = '';
      canonical.protocol = 'https:';
    }

    // Dead URLs from the Wix store, still holding the site's Google rankings.
    // Listed in `run_worker_first` so they reach this line instead of the
    // asset router's 404 page.
    if (path === '/product-page' || path.startsWith('/product-page/')) {
      canonical.pathname = legacyProductTarget(path);
      // Any query string on these was Wix's own and means nothing to the new
      // pages. Dropping it also matches what this redirect did before.
      canonical.search = '';
    }

    // The Wix URLs that never lived under /product-page/. Same reasoning, same
    // treatment: exact match, Wix's query string dropped.
    const legacyPath = LEGACY_PATHS.get(path.toLowerCase());
    if (legacyPath) {
      // A target may name a section of its page ("/shop#accessories"): the
      // browser scrolls there, and Google reads it as the page.
      const [legacyPathname, legacyFragment] = legacyPath.split('#');
      canonical.pathname = legacyPathname;
      canonical.search = '';
      canonical.hash = legacyFragment ? '#' + legacyFragment : '';
    }

    // 308 for POST: a 301 lets the browser downgrade the method to GET, which
    // would silently break a dashboard form submitted from the www host.
    if (canonical.href !== url.href) {
      const permanent = request.method === 'GET' || request.method === 'HEAD';
      return new Response(null, {
        status: permanent ? 301 : 308,
        headers: { location: canonical.href },
      });
    }

    // The webhook authenticates with Snipcart's request token, not the login
    // prompt — Snipcart has no way to send Basic credentials.
    if (path === '/dashboard/hooks/snipcart') {
      try {
        return await guardConfigured(env, () => handleWebhook(request, env));
      } catch (err) {
        return failure(err, request);
      }
    }

    // Public on purpose: the person writing in about a custom build is a
    // shopper, not the shop. Outside guardConfigured — an inquiry has nothing
    // to do with Snipcart.
    if (path === '/api/inquiry') {
      try {
        return await handleInquiry(request, env);
      } catch (err) {
        return failure(err, request);
      }
    }

    // Public on purpose: the cart script asks this so it can repeat the sale
    // code beside the Discounts line. It never says more than the bar already
    // does, and it never says the dates.
    if (path === '/api/promo') {
      return await handlePromoPublic(request, env);
    }

    // Public for the same reason: the customer uploading their artwork is a
    // shopper. Deliberately outside guardConfigured — an upload has nothing to
    // do with Snipcart, and a missing SNIPCART_SECRET shouldn't break the
    // product page.
    if (path === '/api/logo-upload') {
      try {
        return await handleLogoUpload(request, env);
      } catch (err) {
        return failure(err, request);
      }
    }

    // Public on purpose, all of it: Snipcart asks /api/wallet/methods and
    // /api/wallet/refund from its own servers, the buyer's browser asks the
    // rest, and none of them can answer a login prompt. What keeps it honest
    // is the token Snipcart vouches for on every call — see worker/wallet.js.
    if (path.startsWith('/api/wallet/') || path === '/pay') {
      try {
        if (path === '/api/wallet/methods') return await handleWalletMethods(request, env, url.origin, savedCardOffer);
        if (path === '/api/wallet/saved-intent') return await handleSavedIntent(request, env);
        if (path === '/pay' && url.searchParams.get('with') === 'card') return await handleSavedCardPage(request, env, url.origin);
        if (path === '/api/wallet/intent') return await handleWalletIntent(request, env);
        if (path === '/api/wallet/confirm') return await handleWalletConfirm(request, env, url.origin);
        if (path === '/api/wallet/return') return await handleWalletReturn(request, env, url.origin);
        if (path === '/api/wallet/refund') return await handleWalletRefund(request, env);
        if (path === '/pay') return await handleWalletPage(request, env, url.origin);
        return json({ error: 'Not found.' }, 404);
      } catch (err) {
        return failure(err, request);
      }
    }

    // Public on purpose: these are the customer's own account, behind the
    // customer's own sign-in code, not the shop's login. Every route checks the
    // session itself. See worker/accounts.js.
    if (path.startsWith('/api/account/')) {
      try {
        if (path === '/api/account/cards' || path.startsWith('/api/account/cards/')) {
          return await routeCards(path, request, env);
        }
        return await routeAccount(path, request, env);
      } catch (err) {
        return failure(err, request);
      }
    }

    // Apple Pay proves the domain by fetching this before it will show a button.
    if (path === '/.well-known/apple-developer-merchantid-domain-association') {
      return await handleAppleAssociation();
    }

    // Public on purpose. Snipcart's crawler fetches this page to check the
    // price before it will accept the order, and it can't answer a login
    // prompt — the unguessable id in the URL is what keeps a quote private.
    if (path.startsWith('/quote/')) {
      try {
        return await handleQuotePage(path, env);
      } catch (err) {
        return failure(err, request);
      }
    }

    // Storefront images uploaded from the dashboard. Public, like every other
    // picture on the site, and answered before guardConfigured because serving
    // one never touches Snipcart. Cached hard: a key never changes meaning.
    if (path.startsWith('/photo/')) {
      try {
        return await handlePhotoFetch(path, env);
      } catch (err) {
        return failure(err, request);
      }
    }

    // Customer artwork is somebody else's property — it sits behind the same
    // login as the slip it prints on, not out in the open. Answered before
    // guardConfigured because fetching a stored file never touches Snipcart.
    if (path.startsWith('/logo/')) {
      if (!authorized(request, env)) return unauthorized();
      try {
        return await handleLogoFetch(path, env);
      } catch (err) {
        return failure(err, request);
      }
    }

    // The shop's own receipts. Same login as the ledger they belong to, and
    // answered before guardConfigured for the same reason as artwork: reading
    // a stored file never touches Snipcart.
    if (path.startsWith('/receipt/')) {
      if (!authorized(request, env)) return unauthorized();
      try {
        return await handleReceiptFetch(path, env);
      } catch (err) {
        return failure(err, request);
      }
    }

    // The receipt ledger sits outside guardConfigured on purpose: it is the
    // shop's own books and touches Snipcart nowhere except one optional line on
    // the report. A store key that expired must not lock the shop out of its
    // receipts — least of all in the week they're being sent to the accountant.
    if (isExpensePath(path)) {
      if (!authorized(request, env)) return unauthorized();
      try {
        return await routeExpenses(path, request, env, url);
      } catch (err) {
        return failure(err, request);
      }
    }

    if (path === '/packing-slip' || path.startsWith('/dashboard')) {
      if (!authorized(request, env)) return unauthorized();
      return guardConfigured(env, () => route(path, request, env, url));
    }

    // Every storefront page comes through here. While a sale is on, the
    // announcement bar is swapped for it on the way out; the rest of the time
    // this is a straight pass-through. See worker/promo.js.
    let asset = await env.ASSETS.fetch(request);

    // No file answers to this address. It may still be a product the shop
    // added on the dashboard, which has no file anywhere — the Worker builds
    // the page out of the record. Everything else keeps its 404.
    if (asset.status === 404) {
      try {
        const made = await customProductPage(request, env, canonical, path);
        if (made) asset = made;
      } catch (err) {
        console.error('custom product page failed', err?.message || err);
      }
    }

    let decorated = asset;
    try {
      decorated = await withPromoBanner(decorated, request, env);
    } catch (err) {
      // The banner is decoration. A page beats a sale line every time.
      console.error('sale banner failed', err?.message || err);
      decorated = asset;
    }

    // And whatever the shop changed about a product — its photos, its wording
    // — over what the repo says. Same rule: a page carrying the built-in
    // photograph and the built-in words beats no page at all.
    let final = decorated;
    try {
      final = await withCatalog(decorated, request, env);
    } catch (err) {
      console.error('catalog rewrite failed', err?.message || err);
    }
    // Sale prices inside the strap dropdowns, after the dashboard's own option
    // changes so it prices the list the customer actually sees. See
    // worker/sale-options.js.
    try {
      final = await withSaleOptions(final, request, env);
    } catch (err) {
      console.error('sale options failed', err?.message || err);
    }
    try {
      final = await withAccountLinks(final, request, env);
    } catch (err) {
      console.error('account link rewrite failed', err?.message || err);
    }
    return withSecurityHeaders(final);
  },
};

/**
 * The headers every storefront response carries. None of them change what a
 * page does: they stop a browser second-guessing a content type, keep the
 * site on HTTPS once it has been there, and tell it which device features a
 * leather shop has no use for. No content-security-policy — Snipcart, Kit and
 * the Meta pixel each load from their own hosts, and one missed source would
 * blank the cart.
 */
const SECURITY_HEADERS = {
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
};

export function withSecurityHeaders(response) {
  // A response from the ASSETS binding has immutable headers; this copy is
  // the same body and status with headers that can be written to.
  const out = new Response(response.body, response);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!out.headers.has(name)) out.headers.set(name, value);
  }
  return out;
}

async function route(path, request, env, url) {
  // `return await`, not `return` — a bare `return promise` inside try resolves
  // after the catch is out of scope, so a Snipcart outage would escape as a raw
  // Worker exception instead of the error page below.
  try {
    if (path === '/dashboard') return await handleDashboard(request, env, url);
    if (path === '/dashboard/pirate-ship.csv') return await handleCsv(request, env);
    if (path === '/dashboard/api/ship') return await handleShip(request, env);
    if (path === '/dashboard/api/hand-delivered') return await handleHandDelivered(request, env);
    if (path === '/dashboard/api/hand-delivered/undo') return await handleHandDeliveredUndo(request, env);
    if (path === '/dashboard/api/hand-delivered-test') return await handleHandDeliveredTest(request, env);
    if (path === '/dashboard/api/ship-batch') return await handleShipBatch(request, env);
    if (path === '/dashboard/api/ship-test') return await handleShipTest(request, env);
    if (path === '/dashboard/api/customer-mail') return await handleCustomerMail(request, env);
    if (path === '/dashboard/api/customer-mail-test') return await handleCustomerMail(request, env, { test: true });
    if (path === '/dashboard/api/quote') return await handleQuoteCreate(request, env);
    if (path === '/dashboard/api/quote/void') return await handleQuoteVoid(request, env);
    if (path === '/dashboard/api/quote/paid') return await handleQuoteCashPaid(request, env);
    if (path === '/dashboard/api/quote/handed-over') return await handleQuoteHandedOver(request, env);
    if (path === '/dashboard/api/quote/refund') return await handleQuoteRefund(request, env);
    if (path === '/dashboard/api/quote/refund-undo') return await handleQuoteRefundUndo(request, env);
    if (path === '/dashboard/quote-print') return await handleQuotePrint(env, url);
    if (path === BUILD_PRINT_PATH) return await handleBuildPrint(request, env, url);
    if (path === '/dashboard/api/promo') return await handlePromoSave(request, env);
    if (path === '/dashboard/products') return await handleProductsPage(request, env, url);
    if (path === '/dashboard/api/photos') return await handleProducts(request, env, url);
    if (path === '/dashboard/api/product-new') return await handleProductNew(request, env);
    if (path === '/dashboard/api/product-delete') return await handleProductDelete(request, env);
    if (path === '/dashboard/api/photo-upload') return await handlePhotoPost(request, env);
    if (path === '/dashboard/api/recovery/send') return await handleRecoveryPost(request, env);
    if (path === '/dashboard/api/coupon') return await handleCouponPost(request, env);
    if (path === '/dashboard/api/todo') return await handleTodoPost(request, env);
    if (path === '/dashboard/api/todo/send') return await handleTodoSendPost(request, env);
    if (path === '/dashboard/api/alerts/push-test') return await handleAlertsTest(request, env, handlePushTest);
    if (path === '/dashboard/api/alerts/mail-test') return await handleAlertsTest(request, env, handleMailTest);
    if (path === ETSY_CONNECT_PATH) return await handleEtsyConnect(request, env, url);
    if (path === ETSY_CALLBACK_PATH) return await handleEtsyCallback(request, env, url);
    if (path === '/dashboard/api/etsy/file') {
      if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);
      return await handleEtsyFile(request, env);
    }
    if (path === '/dashboard/api/etsy/disconnect') {
      if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);
      return await handleEtsyDisconnect(request, env);
    }
    if (path === '/packing-slip') return await handleSlip(request, env, url);
    return notFound();
  } catch (err) {
    return failure(err, request);
  }
}

function guardConfigured(env, run) {
  if (!env.SNIPCART_SECRET) {
    return page('Not configured', notice(
      'SNIPCART_SECRET is not set.',
      'Run <code>wrangler secret put SNIPCART_SECRET</code> in the site repo, then redeploy.'
    ), { styles: DASHBOARD_STYLES, status: 500 });
  }
  return run();
}

/** HTML pages get an HTML error; fetch() callers get JSON they can show. */
function failure(err, request) {
  const message = err && err.message ? err.message : 'Unexpected error';
  if (wantsJson(request)) return json({ error: message }, 502);

  const missing = /\b404\b/.test(message);
  return page(
    missing ? 'Not found' : 'Snipcart error',
    notice(
      missing ? 'No order with that token.' : 'Could not reach Snipcart.',
      esc(message)
    ),
    { styles: DASHBOARD_STYLES, status: missing ? 404 : 502 }
  );
}

function wantsJson(request) {
  return request.method === 'POST' ||
    (request.headers.get('accept') || '').includes('application/json');
}

function notFound() {
  return page('Not found', notice('Nothing here.', 'Try the <a href="/dashboard">dashboard</a>.'),
    { styles: DASHBOARD_STYLES, status: 404 });
}

/* -------------------------------------------------------- legacy Wix URLs */

/**
 * The Wix store served products at /product-page/<slug>. Those URLs are where
 * Google still holds this site's radio strap rankings — "radio strap" (2,900
 * searches/mo, #60), "custom radio straps" (1,600/mo, #42), "personalized
 * radio straps" (1,600/mo, #50), "custom leather radio strap" (590/mo, #41) —
 * and every one of them has answered 404 since the move off Wix. The ranking
 * history points at a dead page, which is the likeliest reason those terms sit
 * in the 40s and 60s instead of climbing.
 *
 * Only slugs confirmed against the live Google index go in this map. A guess
 * that lands wrong is worse than the fallback: it hands a customer the wrong
 * product and teaches Google the wrong page for the term.
 *
 * To extend — Search Console → Pages → "Not found (404)", filter for
 * /product-page/, and pair each slug with the product it actually sold.
 */
const LEGACY_PRODUCT_URLS = new Map([
  ['custom-radio-strap', '/product-fully-custom-radio-strap'],
  // Added 2026-08-28 from the Search Console 404 list, per the note above.
  // Each slug was confirmed there, not guessed.
  ['basic-adjustable-radio-strap', '/product-basic-radio-strap'],
  ['fully-custom-adjustable-radio-strap', '/product-fully-custom-radio-strap'],
  ['adjustable-glovestrap', '/product-glove-strap'],
  ['helmet-band', '/product-helmet-band'],
  // Added 2026-11-06: Search Console's page report lists it, and the home
  // page's own "referring pages" list names it. The belt still sells.
  ['basket-weave-belt', '/product-basket-weave-belt'],
  // Deliberately NOT mapped, so they keep falling through to /shop:
  // 'all-leather-adjustable-e-collar' and 'helmet-morale-cards' are products
  // the shop no longer makes. There is no honest equivalent, and sending a
  // customer to an unrelated product is worse than the shop page.
]);

/**
 * Unknown slugs go to /shop rather than 404. Google may read a pile of
 * redirects onto one page as a soft 404 and pass little through, but a
 * customer following an old link still lands somewhere they can buy.
 */
function legacyProductTarget(path) {
  const slug = path.slice('/product-page/'.length).toLowerCase();
  return LEGACY_PRODUCT_URLS.get(slug) || '/shop';
}

/**
 * The rest of the dead Wix URLs. These never lived under /product-page/, so
 * they share no prefix and there is nothing to fall back to — each is matched
 * exactly or not at all. The first five were confirmed 404s in Search Console
 * on 2026-08-28, still being crawled by Google as recently as July.
 * /english-refund-policy, Wix's twin of the shipping policy page, was found
 * 404ing live on 2026-09-24.
 *
 * /category/custom-made-radio-straps is the one that matters: it aims a URL
 * Google already knows at /radio-straps, a page it has never crawled.
 */
const LEGACY_PATHS = new Map([
  ['/category/all-products', '/shop'],
  ['/category/custom-made-radio-straps', '/radio-straps'],
  ['/category/untitled-k9', '/shop'],
  ['/english-shipping-policy', '/shipping'],
  ['/english-refund-policy', '/shipping'],
  ['/contact-8', '/contact'],
  // Added 2026-11-06 from the www property's 16-month page report: the two
  // remaining Wix policy pages and the accessories category, which has a
  // section of its own on the shop page.
  ['/english-privacy-policy', '/privacy'],
  ['/english-terms-conditions', '/terms'],
  ['/category/accessories', '/shop#accessories'],
  // Added 2026-11-25. Not confirmed as a Wix URL: the Worker's own logs
  // showed it being asked for and answered 404 that week. It is the address
  // people and crawlers guess for a contact page, and there is only one
  // honest place to send them.
  ['/contact-us', '/contact'],
]);

/* ------------------------------------------------- site verification files */

/**
 * The files Google hands out to prove the site is ours live in the repo root
 * as google<token>.html, one per Google account that asked. They are the only
 * .html addresses the site answers at their full name: Google fetches exactly
 * that URL, and a redirect — to the apex, or to the extensionless address the
 * asset router prefers — reads as "file not found" on its side.
 */
const VERIFICATION_FILE = /^\/google[0-9a-f]+\.html$/;

function isVerificationFile(pathname) {
  return VERIFICATION_FILE.test(pathname);
}

async function verificationFile(url, env) {
  // The asset router serves google<token>.html at /google<token> (its
  // html_handling drops the extension), so ask it for that and answer at the
  // address Google asked for.
  const bare = new URL(url);
  bare.pathname = url.pathname.replace(/\.html$/, '');
  bare.search = '';
  const asset = await env.ASSETS.fetch(new Request(bare.toString()));
  if (!asset.ok) return withSecurityHeaders(asset);
  return withSecurityHeaders(new Response(asset.body, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  }));
}

/* ------------------------------------------------------------------- auth */

function unauthorized() {
  return new Response('Authentication required.', {
    status: 401,
    headers: {
      'WWW-Authenticate': 'Basic realm="Rawhide City Leather", charset="UTF-8"',
      'content-type': 'text/plain; charset=utf-8',
    },
  });
}

function authorized(request, env) {
  // No credentials configured means no access. Never fail open.
  if (!env.SLIP_USER || !env.SLIP_PASS) return false;

  const header = request.headers.get('Authorization') || '';
  const [scheme, encoded] = header.split(' ');
  if (scheme !== 'Basic' || !encoded) return false;

  let decoded;
  try {
    decoded = atob(encoded);
  } catch {
    return false;
  }

  const split = decoded.indexOf(':');
  if (split < 0) return false;

  return (
    constantTimeEqual(decoded.slice(0, split), env.SLIP_USER) &&
    constantTimeEqual(decoded.slice(split + 1), env.SLIP_PASS)
  );
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Browsers attach Basic credentials to cross-site form posts automatically, so
 * a POST alone isn't proof the dashboard sent it. A custom header is: setting
 * one cross-origin requires a CORS preflight, which we never answer.
 */
function fromDashboard(request) {
  return request.method === 'POST' && request.headers.get('x-rawhide-dashboard') === '1';
}

/* -------------------------------------------------------------- dashboard */

async function handleDashboard(request, env, url) {
  if (request.method !== 'GET') return json({ error: 'Use GET.' }, 405);

  const range = url.searchParams.get('range') || DEFAULT_RANGE;
  const [{ orders: siteOrders, truncated }, etsy, quotes, receipts, promo, catalog, todos] = await Promise.all([
    getAllOrders(env),
    // Etsy's orders, already in Snipcart's shape. Never throws and never holds
    // the page up on a failure: off, not connected or broken all come back as
    // an empty list with the reason, and the card says which. See getEtsyOrders.
    getEtsyOrders(env),
    // A missing KV binding shouldn't take the whole dashboard down — the
    // quotes card just renders empty until it's wired up.
    env.QUOTES ? listQuotes(env).catch(() => []) : Promise.resolve([]),
    // Only for the rail's badge, and only ever a count. One list call, run
    // alongside the Snipcart fetch, so it costs the page nothing.
    env.EXPENSES ? listExpenses(env).catch(() => []) : Promise.resolve([]),
    // Never throws — see getPromo.
    getPromo(env),
    // For the sale picker: the products the shop added itself are not in
    // PRODUCTS, and a sale that cannot name one is a sale with a hole in it.
    getCatalog(env),
    // The LWFD list. Never throws - see getTodos.
    getTodos(env),
  ]);
  const orders = [...siteOrders, ...etsy.orders];
  const saleProducts = extraSaleProducts(catalog);
  // Snipcart's copy of the sale rule, so the card shows what is really there.
  // One extra call, only while a rule is live, and null on any failure.
  //
  // The recovery numbers come alongside it. Gathered here rather than inside
  // the card so a Snipcart outage degrades to a card with dashes in it instead
  // of a dashboard that will not render — recoveryStats catches each of its own
  // legs and never throws.
  const [snipcartRule, recovery, coupons] = await Promise.all([
    fetchRule(env, promo),
    recoveryStats(env).catch(() => null),
    recentCoupons(env).catch(() => null),
  ]);
  const stats = analyze(orders, range, { cashJobs: quotes.filter(isPaidCashJob) });
  // The build list writes out what a crew job actually is, and the quote list
  // above carries summaries only. One read per quote job still on the bench,
  // usually none at all. Never throws — a job it could not read links to its
  // printed sheet instead.
  const buildQuotes = await loadBuildQuotes(env, stats.queue, cashJobsWaiting(quotes));

  return page('Dashboard', renderDashboard(stats, {
    truncated,
    quotes,
    buildQuotes,
    toCheck: receipts.filter((r) => !r.checked).length,
    promo,
    promoReady: Boolean(env.PROMO),
    snipcartRule,
    recovery,
    coupons,
    couponsReady: Boolean(env.SNIPCART_SECRET),
    saleProducts,
    todos,
    todosReady: Boolean(env.TODOS),
    todoMailReady: mailerConfigured(env),
    mailReady: mailerConfigured(env),
    alerts: alertsState(env),
    etsy,
  }), {
    styles: DASHBOARD_STYLES + BUILD_STYLES + TODO_STYLES + PROMO_STYLES + RECOVERY_STYLES + COUPON_STYLES +
      ALERTS_STYLES + CUSTOMER_MAIL_STYLES + ETSY_STYLES,
    script: DASHBOARD_SCRIPT + BUILD_SCRIPT + TODO_SCRIPT + promoScript(saleProducts) + RECOVERY_SCRIPT +
      COUPON_SCRIPT + ALERTS_SCRIPT + CUSTOMER_MAIL_SCRIPT + ETSY_SCRIPT,
  });
}

/**
 * The build list on paper: the dashboard card's rows as a sheet for the bench,
 * with a box to tick beside every holster and sway strap.
 *
 * It reads what the card reads, the same way — the queue as analyze() sorts
 * it, the cash jobs still to hand over, and the quote records for the crew
 * jobs among them — so the sheet and the screen cannot disagree about what is
 * owed or what is next. Only the queue is used; which range the numbers would
 * have covered makes no difference to it.
 */
async function handleBuildPrint(request, env, url) {
  if (request.method !== 'GET') return json({ error: 'Use GET.' }, 405);

  const [{ orders: siteOrders }, etsy, quotes] = await Promise.all([
    getAllOrders(env),
    // Etsy's too, or the paper would be missing work the screen lists.
    getEtsyOrders(env),
    // The same rule as the dashboard: no quotes is a thinner list, not no list.
    env.QUOTES ? listQuotes(env).catch(() => []) : Promise.resolve([]),
  ]);
  const { queue } = analyze([...siteOrders, ...etsy.orders], DEFAULT_RANGE);
  const cashWaiting = cashJobsWaiting(quotes);
  // Never throws — see loadBuildQuotes.
  const buildQuotes = await loadBuildQuotes(env, queue, cashWaiting);

  return page('Build list', renderBuildSheet(queue, cashWaiting, {
    quotes: buildQuotes,
    view: url.searchParams.get('view'),
  }), { styles: SLIP_STYLES + BUILD_STYLES + BUILD_SHEET_STYLES });
}

/* ------------------------------------------------------------- sale banner */

async function handlePromoSave(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);
  if (!env.PROMO) {
    return json({
      error: 'Sale storage is not set up. Create the KV namespace and add the ' +
        'PROMO binding to wrangler.jsonc — see the README.',
    }, 500);
  }

  const body = await request.json().catch(() => ({}));

  let promo;
  try {
    promo = buildPromo(body, new Date(), extraSaleProducts(await getCatalog(env)));
  } catch (err) {
    if (err instanceof PromoError) return json({ error: err.message }, 400);
    throw err;
  }

  // Carry the Snipcart bookkeeping across — the form never sees it. A stale
  // read here is harmless: the sync checks Snipcart by name before creating.
  const previous = await getPromo(env);
  if (previous && previous.snipcart) promo.snipcart = previous.snipcart;

  // Saved first, synced second. If Snipcart refuses, the banner is still
  // saved and the card says why; the hourly run tries again.
  await putPromo(env, promo);
  const { snipcart } = await syncPromo(env, promo);

  const state = promoState(promo);
  return json({
    ok: true,
    promo,
    state,
    text: bannerText(promo),
    sentence: stateSentence(promo),
    snipcart,
    snipcartSentence: snipcartSentence(promo),
  });
}

/**
 * Cached for a minute at the edge, the same as the KV read behind it, so a
 * busy day costs one KV read per colo per minute rather than one per cart.
 */
async function handlePromoPublic(request, env) {
  if (request.method !== 'GET') return json({ error: 'Use GET.' }, 405);
  const promo = await getPromo(env);
  return new Response(JSON.stringify(publicPromo(promo)), {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=60',
    },
  });
}

/* --------------------------------------------------------- product photos */

/**
 * The product editor. Renders whatever is in the record over what the repo
 * says, and explains how to finish the setup instead of offering an editor
 * that cannot store anything.
 */
async function handleProductsPage(request, env, url) {
  if (request.method !== 'GET') return json({ error: 'Use GET.' }, 405);

  const [record, builtIn, receipts] = await Promise.all([
    getCatalog(env),
    // What every product page and the feed say today, so the wording boxes
    // open on real text rather than empty.
    readBuiltIn(env, url.origin),
    // Only for the rail's badge, so the nav says the same thing on every page.
    env.EXPENSES ? listExpenses(env).catch(() => []) : Promise.resolve([]),
  ]);

  return page('Products', renderProductsPage(record, {
    ready: Boolean(env.CATALOG && env.PHOTOS),
    builtIn,
    railCounts: { toCheck: receipts.filter((r) => !r.checked).length },
  }), {
    styles: DASHBOARD_STYLES + PRODUCTS_STYLES + CUSTOM_STYLES,
    script: productsScript(record, builtIn) + customScript(record),
  });
}

async function handleProducts(request, env, url) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);
  return await handleProductSave(request, env, url.origin);
}

/** A product the shop added itself: created here, and edited here after that. */
async function handleProductNew(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);
  return await handleCustomSave(request, env);
}

async function handleProductDelete(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);
  return await handleCustomDelete(request, env);
}

/**
 * One recovery coupon, sent by hand from the card. The only thing in this
 * Worker that emails a customer on a button press rather than on a schedule,
 * so it sits behind the same dashboard-only check as every other write.
 */
async function handleRecoveryPost(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);
  return await handleRecoverySend(request, env);
}

/** The LWFD to-do list. Every change is one action on the stored record. */
async function handleTodoPost(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);
  return await handleTodoChange(request, env);
}

async function handleTodoSendPost(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);
  return await handleTodoSendNow(request, env);
}

/** The Alerts & email card's two test buttons. */
async function handleAlertsTest(request, env, run) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);
  return await run(env);
}

/** A one-off code for one person. Mints it; sending it is the shop's own job. */
async function handleCouponPost(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);
  return await handleCouponCreate(request, env);
}

async function handlePhotoPost(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);
  return await handlePhotoUpload(request, env);
}

/* ------------------------------------------------------------------ quotes */

function guardQuotes(env) {
  if (env.QUOTES) return null;
  return json({
    error: 'Quote storage is not set up. Create the KV namespace and add the ' +
      'QUOTES binding to wrangler.jsonc — see the README.',
  }, 500);
}

async function handleQuoteCreate(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);
  const missing = guardQuotes(env);
  if (missing) return missing;

  const body = await request.json().catch(() => ({}));

  let quote;
  try {
    // Frozen into the quote at creation. See quoteDiscountRate.
    quote = buildQuote(body, { discountRate: quoteDiscountRate(await getPromo(env)) });
  } catch (err) {
    // A validation complaint is the shop's typo, not a server fault — 400 so
    // the form shows the message instead of the generic error page.
    if (err instanceof QuoteError) return json({ error: err.message }, 400);
    throw err;
  }

  await putQuote(env, quote);

  return json({
    ok: true,
    id: quote.id,
    total: quote.total,
    grandTotal: quote.grandTotal,
    payment: quote.payment,
    listPrice: quote.listPrice,
    url: new URL('/quote/' + quote.id, request.url).toString(),
  });
}

async function handleQuoteVoid(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);
  const missing = guardQuotes(env);
  if (missing) return missing;

  const body = await request.json().catch(() => ({}));
  const id = String(body.id || '');
  if (!isQuoteId(id)) return json({ error: 'Bad quote id.' }, 400);

  try {
    const quote = await voidQuote(env, id);
    if (!quote) return json({ error: 'No quote with that id.' }, 404);
    return json({ ok: true, id });
  } catch (err) {
    if (err instanceof QuoteError) return json({ error: err.message }, 409);
    throw err;
  }
}

/**
 * Stamps a cash quote collected. Card quotes are refused here on purpose —
 * those get stamped by the webhook when the order lands, and a hand stamp on
 * one would say paid with nothing in the till to back it.
 */
async function handleQuoteCashPaid(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);
  const missing = guardQuotes(env);
  if (missing) return missing;

  const body = await request.json().catch(() => ({}));
  const id = String(body.id || '');
  if (!isQuoteId(id)) return json({ error: 'Bad quote id.' }, 400);

  try {
    const quote = await markQuoteCashPaid(env, id, { method: body.method });
    if (!quote) return json({ error: 'No quote with that id.' }, 404);
    return json({ ok: true, id, paidAt: quote.paidAt, paidMethod: quote.paidMethod });
  } catch (err) {
    if (err instanceof QuoteError) return json({ error: err.message }, 409);
    throw err;
  }
}

/**
 * Money went back across the counter on a cash job. This only writes it down —
 * nothing here moves money — so the revenue figures stop counting it.
 */
async function handleQuoteRefund(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);
  const missing = guardQuotes(env);
  if (missing) return missing;

  const body = await request.json().catch(() => ({}));
  const id = String(body.id || '');
  if (!isQuoteId(id)) return json({ error: 'Bad quote id.' }, 400);

  try {
    const quote = await refundCashQuote(env, id, body.amount);
    if (!quote) return json({ error: 'No quote with that id.' }, 404);
    return json({ ok: true, id, refundedAmount: quote.refundedAmount, grandTotal: quote.grandTotal });
  } catch (err) {
    if (err instanceof QuoteError) return json({ error: err.message }, 409);
    throw err;
  }
}

/** Takes back the last refund written down on a cash job — most recent first. */
async function handleQuoteRefundUndo(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);
  const missing = guardQuotes(env);
  if (missing) return missing;

  const body = await request.json().catch(() => ({}));
  const id = String(body.id || '');
  if (!isQuoteId(id)) return json({ error: 'Bad quote id.' }, 400);

  try {
    const result = await undoCashRefund(env, id);
    if (!result) return json({ error: 'No quote with that id.' }, 404);
    return json({ ok: true, id, undone: result.undone, refundedAmount: result.quote.refundedAmount });
  } catch (err) {
    if (err instanceof QuoteError) return json({ error: err.message }, 409);
    throw err;
  }
}

/**
 * A paid cash job is out the door. It has no Snipcart order to mark Shipped,
 * so this stamp is what clears it from the ship queue.
 */
async function handleQuoteHandedOver(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);
  const missing = guardQuotes(env);
  if (missing) return missing;

  const body = await request.json().catch(() => ({}));
  const id = String(body.id || '');
  if (!isQuoteId(id)) return json({ error: 'Bad quote id.' }, 400);

  try {
    const quote = await markQuoteHandedOver(env, id);
    if (!quote) return json({ error: 'No quote with that id.' }, 404);
    return json({ ok: true, id, handedOverAt: quote.handedOverAt });
  } catch (err) {
    if (err instanceof QuoteError) return json({ error: err.message }, 409);
    throw err;
  }
}

/**
 * The paper copy — the invoice for a cash job, or a quote to hand over instead
 * of email. Behind the dashboard login: this is the shop's own sheet, and the
 * customer's copy is the /quote/ link.
 *
 * Status comes off the stored record alone, without pulling the order list.
 * That's a page of Snipcart's API for one printout, and the only thing it
 * would add is catching a card quote whose paid webhook never fired.
 */
async function handleQuotePrint(env, url) {
  if (!env.QUOTES) return notFound();

  const id = url.searchParams.get('id') || '';
  if (!isQuoteId(id)) return notFound();

  const quote = await getQuote(env, id);
  if (!quote) return notFound();

  return page(`Quote ${quote.id}`, renderQuoteSheet(quote, {
    status: quoteStatus(quote),
    origin: url.origin,
  }), { styles: SLIP_STYLES + QUOTE_SHEET_STYLES });
}

/**
 * The crew's page. Unauthenticated, so it says as little as possible about
 * anything but the one quote whose id was in the URL.
 */
async function handleQuotePage(path, env) {
  const id = path.slice('/quote/'.length);
  if (!env.QUOTES || !isQuoteId(id)) return quoteGone();

  const quote = await getQuote(env, id);
  if (!quote) return quoteGone();

  const status = quoteStatus(quote);
  // Priced against the sale on today, not the one on the day it was written.
  const discountRate = quoteDiscountRate(await getPromo(env));

  return new Response(renderQuotePage(quote, { status, discountRate }), {
    // 410 on a dead quote is deliberate. Snipcart's crawler treats a non-2xx
    // as a failed price check, so an expired or voided link can't be paid even
    // if someone kept the checkout tab open.
    status: status === 'expired' || status === 'void' ? 410 : 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
      'referrer-policy': 'no-referrer',
    },
  });
}

/** One page for "no such quote" and "not yours to see" — they look identical. */
function quoteGone() {
  return page('Quote not found', notice(
    'No quote here.',
    'This link is wrong, or the quote has been withdrawn. Check with the shop at ' +
    '<a href="mailto:rawhidecityleather@gmail.com">rawhidecityleather@gmail.com</a>.'
  ), { styles: DASHBOARD_STYLES, status: 404 });
}

/* ------------------------------------------------------------ pirate ship */

async function handleCsv(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);

  const body = await request.json().catch(() => ({}));
  const tokens = (Array.isArray(body.tokens) ? body.tokens : [])
    .filter((t) => typeof t === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(t))
    .slice(0, 250);

  if (!tokens.length) return json({ error: 'No orders selected.' }, 400);

  // Fetched one at a time rather than reused from the list: an address typo'd
  // into a label costs a wasted stamp, so take the authoritative record.
  const orders = await getOrders(env, tokens);
  const csv = pirateShipCsv(orders);

  return new Response(csv, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="pirate-ship-${tokens.length}-orders.csv"`,
      'cache-control': 'no-store',
    },
  });
}

/* ---------------------------------------------------------------- shipping */

/** Carrier numbers are alphanumeric. Anything else is a typo, not a label. */
function cleanTracking(value) {
  const n = String(value || '').replace(/[\s-]+/g, '').toUpperCase();
  return /^[0-9A-Z]{8,40}$/.test(n) ? n : '';
}

async function markShipped(env, token, trackingNumber) {
  return putJson(env, '/orders/' + encodeURIComponent(token), {
    status: 'Shipped',
    trackingNumber,
    trackingUrl: trackingUrlFor(trackingNumber),
  });
}

/**
 * An order handed to the customer in person. No label and no tracking number.
 * Delivered rather than Shipped, so the queue drops it and the customer's
 * account page shows it done, not in transit.
 *
 * Emails the customer a thank-you only when `notify` is exactly true — the same
 * rule as the ship form. See worker/delivered-mail.js.
 */
async function handleHandDelivered(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);

  const body = await request.json().catch(() => ({}));
  const token = String(body.token || '');
  if (!/^[A-Za-z0-9-]{8,64}$/.test(token)) return json({ error: 'Bad order token.' }, 400);

  await putJson(env, '/orders/' + encodeURIComponent(token), { status: 'Delivered' });
  if (body.notify !== true) return json({ ok: true, token, status: 'Delivered', emailed: false });

  try {
    const order = await getOrder(env, token);
    await sendDeliveredEmail(env, order);
    return json({ ok: true, token, status: 'Delivered', emailed: true });
  } catch (err) {
    // The customer has the piece either way. Say the email failed rather than
    // failing the call and leaving the shop unsure which half happened.
    console.error('delivered email failed', err?.message || err);
    return json({
      ok: true, token, status: 'Delivered', emailed: false,
      emailError: err?.message || 'The email did not send.',
    });
  }
}

async function handleHandDeliveredTest(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);

  try {
    const sent = await sendTestDeliveredEmail(env);
    return json({ ok: true, to: sent.to });
  } catch (err) {
    return json({ error: err?.message || 'The email did not send.' }, 502);
  }
}

/**
 * The wrong row got the Hand delivered button. Back to Processed — the state a
 * paid order sits in while it waits — so it rejoins the queue.
 *
 * Only an order that looks hand delivered can come back: Delivered with no
 * tracking number. One that really went out with a label is refused, so a
 * stray click can't put a shipped package back on the bench.
 */
async function handleHandDeliveredUndo(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);

  const body = await request.json().catch(() => ({}));
  const token = String(body.token || '');
  if (!/^[A-Za-z0-9-]{8,64}$/.test(token)) return json({ error: 'Bad order token.' }, 400);

  const order = await getOrder(env, token);
  if (order?.status !== 'Delivered') {
    return json({ error: 'That order is not marked Delivered, so there is nothing to undo.' }, 409);
  }
  if (String(order.trackingNumber || '').trim()) {
    return json({ error: 'That order has a tracking number, so it really shipped. Change it in Snipcart if you need to.' }, 409);
  }

  await putJson(env, '/orders/' + encodeURIComponent(token), { status: 'Processed' });
  return json({ ok: true, token, status: 'Processed' });
}

async function handleShip(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);

  const body = await request.json().catch(() => ({}));
  const token = String(body.token || '');
  const trackingNumber = cleanTracking(body.trackingNumber);
  const notify = body.notify === true;

  if (!/^[A-Za-z0-9-]{8,64}$/.test(token)) return json({ error: 'Bad order token.' }, 400);
  if (!trackingNumber) return json({ error: "That doesn't look like a tracking number." }, 400);

  await markShipped(env, token, trackingNumber);

  // Only when asked. A Pirate Ship label has already mailed the customer an
  // hour after it was bought, and this is the box for the package that went out
  // without one. See worker/shipped-mail.js.
  if (!notify) return json({ ok: true, token, trackingNumber, emailed: false });

  try {
    const order = await getOrder(env, token);
    await sendShippedEmail(env, order, trackingNumber);
    return json({ ok: true, token, trackingNumber, emailed: true });
  } catch (err) {
    // The package really did ship. Report the email failure rather than
    // failing the whole call and leaving the shop unsure which half happened.
    console.error('shipped email failed', err?.message || err);
    return json({
      ok: true, token, trackingNumber, emailed: false,
      emailError: err?.message || 'The email did not send.',
    });
  }
}

/**
 * Sends the shipped email to the shop's own inbox so it can be looked at
 * without shipping anything. Takes no body: the recipient is fixed in
 * worker/shipped-mail.js and cannot be pointed at a customer.
 */
async function handleShipTest(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);

  try {
    const sent = await sendTestShippedEmail(env);
    return json({ ok: true, to: sent.to });
  } catch (err) {
    return json({ error: err?.message || 'The email did not send.' }, 502);
  }
}

/* ----------------------------------------------------------- customer note */

/**
 * One note to one customer, typed on the dashboard. The body carries an order
 * token, a subject and a message — never an address. The order is fetched
 * fresh and the mail goes to the email on it, so the only people this can
 * reach are people who have placed an order. See worker/customer-mail.js.
 *
 * The draft is checked before Snipcart is asked for anything: a blank note
 * should not cost a request.
 *
 * With `test` set, the same note goes to the shop inbox instead of the
 * customer, so the shop can see how it reads first. The recipient is fixed in
 * worker/customer-mail.js and cannot be pointed anywhere else.
 */
async function handleCustomerMail(request, env, { test = false } = {}) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);

  const body = await request.json().catch(() => ({}));
  const token = String(body.token || '');
  if (!/^[A-Za-z0-9-]{8,64}$/.test(token)) return json({ error: 'Bad order token.' }, 400);

  const draft = checkDraft(body);
  if (draft.error) return json({ error: draft.error }, 400);

  const order = await getOrder(env, token);
  try {
    const sent = test
      ? await sendTestCustomerEmail(env, order, draft)
      : await sendCustomerEmail(env, order, draft);
    return json({
      ok: true,
      test,
      to: sent.to,
      copy: sent.copy || '',
      provider: sent.provider || '',
      resendError: sent.resendError || '',
    });
  } catch (err) {
    return json({ error: err?.message || 'The email did not send.' }, 502);
  }
}

async function handleShipBatch(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);

  const body = await request.json().catch(() => ({}));
  const text = String(body.text || '');
  if (!text.trim()) return json({ error: 'Nothing pasted.' }, 400);

  const { orders } = await getAllOrders(env);
  const { matched, unmatched } = parseTrackingPaste(text, orders);

  const shipped = [];
  const failed = [];

  // Sequential on purpose — a dozen writes at once invites Snipcart's rate
  // limiter, and a half-applied batch is worse than a slow one.
  for (const row of matched) {
    const trackingNumber = cleanTracking(row.trackingNumber);
    if (!trackingNumber) {
      failed.push({ invoiceNumber: row.invoiceNumber, error: 'unreadable tracking number' });
      continue;
    }
    try {
      await markShipped(env, row.token, trackingNumber);
      shipped.push({ invoiceNumber: row.invoiceNumber, trackingNumber });
    } catch (err) {
      failed.push({ invoiceNumber: row.invoiceNumber, error: err.message });
    }
  }

  return json({ ok: true, shipped, failed, unmatched });
}

/* ---------------------------------------------------------------- webhook */

/**
 * Fires when a tracking number lands on an order from anywhere — Snipcart's own
 * dashboard, this dashboard, or the API — and flips the order to Shipped so the
 * status never disagrees with reality.
 *
 * Register it in Snipcart under Store Configurations → Webhooks:
 *   https://rawhidecityleather.com/dashboard/hooks/snipcart
 */
async function handleWebhook(request, env) {
  // Token first, method second: an unauthenticated probe should learn nothing
  // about this endpoint, not even which verbs it takes.
  const token = request.headers.get('X-Snipcart-RequestToken');
  if (!await validateRequestToken(env, token)) {
    return json({ error: 'Invalid request token.' }, 401);
  }

  if (request.method !== 'POST') return json({ error: 'Use POST.' }, 405);

  const body = await request.json().catch(() => ({}));

  if (body.eventName === 'order.completed') {
    // Meta first, and it never throws: the quote stamp below decides the
    // status code Snipcart sees, and a Meta hiccup must not trigger a retry.
    const meta = await sendPurchase(env, body.content || {}, { mode: body.mode });
    // The phone, same rule: never throws, never decides the status code. Live
    // orders only — a test checkout is the shop testing, not a sale.
    if (!body.mode || body.mode === 'Live') {
      const pushed = await push(env, orderPush(body.content || {}));
      if (!pushed.sent && pushed.reason !== 'not configured') console.log('order push failed:', pushed.reason);
    }
    const res = await handleQuotePaid(body.content || {}, env);
    if (!meta.sent) console.log('meta capi skipped:', meta.reason);
    return res;
  }

  if (body.eventName !== 'order.trackingNumber.changed') {
    return json({ ok: true, ignored: body.eventName || 'unknown event' });
  }

  const order = body.content || {};
  const trackingNumber = cleanTracking(body.trackingNumber || order.trackingNumber);

  if (!order.token) return json({ ok: true, skipped: 'no order token' });
  if (!trackingNumber) return json({ ok: true, skipped: 'tracking number cleared' });

  // Already out the door, or never going out. Also stops the update this
  // handler makes from bouncing back through the webhook a second time.
  if (isShipped(order) || isCancelled(order)) {
    return json({ ok: true, skipped: 'order is ' + order.status });
  }

  try {
    const patch = { status: 'Shipped' };
    // Don't overwrite a carrier link Snipcart or the shop already set.
    if (!(body.trackingUrl || order.trackingUrl)) {
      patch.trackingUrl = trackingUrlFor(trackingNumber);
    }
    await putJson(env, '/orders/' + encodeURIComponent(order.token), patch);
  } catch (err) {
    // Non-2xx tells Snipcart to retry, which is what a transient failure wants.
    return json({ error: err.message }, 502);
  }

  return json({ ok: true, shipped: order.invoiceNumber || order.token });
}

/**
 * A quote just got paid — stamp it so its link stops taking money and the
 * customer sees "paid" instead of a live button.
 *
 * Only a convenience. The dashboard decides paid/unpaid by matching real
 * Snipcart orders, so if this event was never registered nothing breaks; the
 * link just stays live until it expires.
 */
async function handleQuotePaid(order, env) {
  if (!env.QUOTES) return json({ ok: true, skipped: 'no quote storage' });

  const item = (order.items || []).find((i) =>
    String(i.id || '').startsWith(QUOTE_ITEM_PREFIX));
  if (!item) return json({ ok: true, skipped: 'not a quote order' });

  try {
    const quote = await markQuotePaid(env, item.id, order);
    return json({ ok: true, quote: quote ? quote.id : 'already marked' });
  } catch (err) {
    return json({ error: err.message }, 502);
  }
}

/* ---------------------------------------------------------------- expenses */

const EXPENSE_PATHS = new Set([
  '/dashboard/expenses',
  '/dashboard/expenses.csv',
  '/dashboard/expenses/report',
  '/dashboard/api/receipt',
  '/dashboard/api/expense',
  '/dashboard/api/expense/delete',
]);

function isExpensePath(path) {
  return EXPENSE_PATHS.has(path);
}

const SITE_HOST = 'rawhidecityleather.com';

/**
 * Everything the dashboard login guards, which is also what Cloudflare Access
 * guards on the real domain. The Snipcart webhook lives under /dashboard but
 * is called by Snipcart's servers, which can't sign in, so it is not on this
 * list and Access has a bypass for it.
 */
export function isBehindLogin(path) {
  if (path === '/dashboard/hooks/snipcart') return false;
  return path === '/dashboard' || path.startsWith('/dashboard/')
    || path === '/packing-slip'
    || path.startsWith('/logo/')
    || path.startsWith('/receipt/');
}

async function routeExpenses(path, request, env, url) {
  const missing = guardLedger(env, request);
  if (missing) return missing;

  if (path === '/dashboard/expenses') return await handleExpensesPage(request, env, url);
  if (path === '/dashboard/expenses.csv') return await handleExpensesCsv(request, env, url);
  if (path === '/dashboard/expenses/report') return await handleExpenseReport(request, env, url);
  if (path === '/dashboard/api/receipt') return await handleReceiptUpload(request, env);
  if (path === '/dashboard/api/expense') return await handleExpenseSave(request, env);
  if (path === '/dashboard/api/expense/delete') return await handleExpenseDelete(request, env);
  return notFound();
}

function guardLedger(env, request) {
  if (env.EXPENSES) return null;

  const message = 'Receipt storage is not set up. Create the KV namespace and add ' +
    'the EXPENSES binding to wrangler.jsonc — see the README.';

  if (wantsJson(request)) return json({ error: message }, 500);
  return page('Not configured', notice('Receipts are not set up yet.', esc(message)),
    { styles: EXPENSE_STYLES, status: 500 });
}

/**
 * Which year's book to open. Anything unparseable falls back to this one rather
 * than erroring — a hand-edited URL should show a page, not a stack trace.
 */
function cleanYear(value, now = new Date()) {
  const current = now.getUTCFullYear();
  const asked = Number(String(value || '').trim());
  if (!Number.isInteger(asked) || asked < 2024 || asked > current + 1) return String(current);
  return String(asked);
}

async function handleExpensesPage(request, env, url) {
  if (request.method !== 'GET') return json({ error: 'Use GET.' }, 405);

  const year = cleanYear(url.searchParams.get('year'));
  const records = await listExpenses(env);
  const sums = totals(forYear(records, year));

  return page('Receipts', renderExpensesPage(records, {
    year,
    years: yearsPresent(records),
    sums,
    railCounts: { toCheck: records.filter((r) => !r.checked).length },
  }), { styles: EXPENSE_STYLES, script: EXPENSES_SCRIPT });
}

async function handleExpensesCsv(request, env, url) {
  if (request.method !== 'GET') return json({ error: 'Use GET.' }, 405);

  const year = cleanYear(url.searchParams.get('year'));
  const records = await listExpenses(env);
  const csv = expensesCsv(forYear(records, year));

  return new Response(csv, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="rawhide-expenses-${year}.csv"`,
      'cache-control': 'no-store',
    },
  });
}

async function handleExpenseReport(request, env, url) {
  if (request.method !== 'GET') return json({ error: 'Use GET.' }, 405);

  const year = cleanYear(url.searchParams.get('year'));
  const images = url.searchParams.get('images') === '1';
  const records = await listExpenses(env);
  const sums = totals(forYear(records, year));

  // Deliberately touches nothing but KV.
  //
  // An earlier version put the year's sales on this page beside the spending,
  // read from Snipcart. It cost a walk of the entire order history to render
  // one row, and it made the one document with a deadline on it depend on the
  // store API being up and the key being current — which is exactly the thing
  // that will have quietly expired by the time anyone opens this in January.
  // The packet is a receipt summary. Sales come off the store's own reports.
  return page(`Expenses ${year}`, renderExpenseReport(records, { year, sums, images }),
    { styles: REPORT_STYLES });
}

async function handleReceiptUpload(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);

  const stored = await storeUpload(request, env);
  if (stored.error) return json({ error: stored.error }, stored.status || 400);

  const record = buildExpense(stored);
  await putExpense(env, record);

  // `why` rides alongside rather than into the record: it describes this one
  // reading, not the receipt, and the upload line is the only place it belongs.
  // Without it a row that came back empty gave the shop no idea whether the
  // file was unreadable, the model was down, or it simply had no text.
  return json({ ok: true, record, why: stored.draft?.why || '' });
}

async function handleExpenseSave(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);

  const body = await request.json().catch(() => ({}));
  const id = String(body.id || '');
  if (!isExpenseId(id)) return json({ error: 'Bad receipt id.' }, 400);

  const record = await getExpense(env, id);
  if (!record) return json({ error: 'No receipt with that id.' }, 404);

  let updated;
  try {
    updated = applyEdit(record, body);
  } catch (err) {
    // The shop's typo, not a server fault — 400 so the row shows the message.
    if (err instanceof ExpenseError) return json({ error: err.message }, 400);
    throw err;
  }

  await putExpense(env, updated);
  return json({ ok: true, record: updated });
}

async function handleExpenseDelete(request, env) {
  if (!fromDashboard(request)) return json({ error: 'Bad request.' }, 403);

  const body = await request.json().catch(() => ({}));
  const id = String(body.id || '');
  if (!isExpenseId(id)) return json({ error: 'Bad receipt id.' }, 400);

  const record = await deleteExpense(env, id);
  if (!record) return json({ error: 'No receipt with that id.' }, 404);

  // The row is already gone from KV. A photo left behind in R2 is untidy; a
  // row pointing at a photo that isn't there is a broken page, so the file goes
  // second and its failure doesn't undo the delete.
  if (record.key) {
    await deleteReceipt(env, record.key).catch((err) =>
      console.error('receipt file not deleted', record.key, err?.message || err));
  }

  return json({ ok: true, id });
}

/* ------------------------------------------------------------ packing slip */

async function handleSlip(request, env, url) {
  const token = url.searchParams.get('token');

  // The old token-less listing lived here; the dashboard does that job now.
  if (!token) return Response.redirect(new URL('/dashboard', url).toString(), 302);

  const order = await getOrder(env, token);

  // ?raw=1 dumps the untouched API response, for checking field names.
  if (url.searchParams.get('raw')) {
    return new Response(JSON.stringify(order, null, 2), {
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });
  }

  return page(`Order ${order.invoiceNumber || ''}`.trim(),
    renderSlip(order, { quote: await quoteForOrder(env, order) }), {
      styles: SLIP_STYLES,
      script: SLIP_SCRIPT,
    });
}

/** The quote an order came from, if it came from one. Null is the normal case. */
async function quoteForOrder(env, order) {
  if (!env.QUOTES) return null;

  const item = (order.items || []).find((i) =>
    String(i.id || '').startsWith(QUOTE_ITEM_PREFIX));
  if (!item) return null;

  // A slip that can't reach KV should still print. The exemption block is the
  // only thing missing, and the alternative is no packing slip at all.
  return getQuote(env, String(item.id).slice(QUOTE_ITEM_PREFIX.length)).catch(() => null);
}

// Exported so the layout can be previewed against a fixture without a live key.
export { renderSlip, renderDashboard, analyze, page };
