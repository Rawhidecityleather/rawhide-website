/**
 * Runs every suite. No dependencies, no install:
 *
 *   node worker/tests/run.mjs           everything
 *   node worker/tests/run.mjs slip      just the suites whose file matches
 *
 * Exits non-zero on any failure, so it works as a pre-deploy gate.
 */

import { report } from './harness.mjs';

const SUITES = [
  ['email-in', () => import('./email-in.test.mjs')],
  ['expenses', () => import('./expenses.test.mjs')],
  ['inquiry', () => import('./inquiry.test.mjs')],
  ['lib', () => import('./lib.test.mjs')],
  ['meta-capi', () => import('./meta-capi.test.mjs')],
  ['mime', () => import('./mime.test.mjs')],
  ['photos', () => import('./photos.test.mjs')],
  ['product-copy', () => import('./product-copy.test.mjs')],
  ['product-options', () => import('./product-options.test.mjs')],
  ['custom-product', () => import('./custom-product.test.mjs')],
  ['promo', () => import('./promo.test.mjs')],
  ['sale-options', () => import('./sale-options.test.mjs')],
  ['quote', () => import('./quote.test.mjs')],
  ['recovery', () => import('./recovery.test.mjs')],
  ['recovery-card', () => import('./recovery-card.test.mjs')],
  ['coupon', () => import('./coupon.test.mjs')],
  ['accounts', () => import('./accounts.test.mjs')],
  ['alerts', () => import('./alerts.test.mjs')],
  ['todo', () => import('./todo.test.mjs')],
  ['shipped-mail', () => import('./shipped-mail.test.mjs')],
  ['delivered-mail', () => import('./delivered-mail.test.mjs')],
  ['customer-mail', () => import('./customer-mail.test.mjs')],
  ['build-list', () => import('./build-list.test.mjs')],
  ['etsy', () => import('./etsy.test.mjs')],
  ['slip', () => import('./slip.test.mjs')],
  ['tracking-in', () => import('./tracking-in.test.mjs')],
  ['uploads', () => import('./uploads.test.mjs')],
  ['wallet', () => import('./wallet.test.mjs')],
  ['worker', () => import('./worker.test.mjs')],
  ['site-content', () => import('./site-content.test.mjs')],
  ['stamps', () => import('./stamps.test.mjs')],
];

const filter = process.argv[2];
const selected = filter ? SUITES.filter(([name]) => name.includes(filter)) : SUITES;

if (!selected.length) {
  console.error(`No suite matches "${filter}". Available: ${SUITES.map((s) => s[0]).join(', ')}`);
  process.exit(1);
}

for (const [name, load] of selected) {
  try {
    const mod = await load();
    await mod.default();
  } catch (err) {
    // A suite that throws on import or blows up mid-run is itself a failure —
    // report it and keep going, so one broken file doesn't hide the rest.
    console.log(`\n${name}`);
    console.log(`  FAIL  suite crashed  — ${err.constructor.name}: ${err.message}`);
    console.log(err.stack.split('\n').slice(1, 4).join('\n'));
    process.exitCode = 1;
  }
}

process.exit(report() > 0 ? 1 : process.exitCode || 0);
