// api/checkout.js
// Vercel serverless function. Deploy path: /api/checkout
// This route also serves the plan-status check (body { action: 'plan', ... }), which lives in _lib/plan.js: the api/ folder is at
// the 12-function limit, so there is no api/plan.js. Plan requests are handed off before checkout's own guard, so they keep
// plan's own rate caps.
// Request:  { userId: string, plan: 'monthly' | 'semester' | 'yearly', currency?: 'usd' | 'cad' }  (all one-time passes; the group pass is a later step)
//   currency = what the wall showed (from /api/plan (wantPrices)). If it is missing the visitor's country decides (CA -> cad, else usd); see _lib/pricing.js.
// Response: { url: string }  (the extension opens it in a new tab, from a student click only)
// Parent purchase (from the site, no install): { kind: 'code', plan, currency? }. No userId and no client_reference_id; the session
//   metadata carries kind:'code', the webhook mints a code, and success_url is thanks.html?session_id=... which shows it.
// Code actions (body { action: 'code' | 'redeem', ... }) are handed to _lib/codes.js before this route's own guard, like 'plan'.
// Landing-page visit counts (body { action: 'visit', attr }) are handed to _lib/attribution.js the same way.
// Attribution: a parent purchase may carry attr: { src, utm_source, utm_medium, utm_campaign, utm_content, utm_term } (cleaned in
//   _lib/attrtags.js). It goes into the Checkout session metadata AND the PaymentIntent metadata (Stripe does not copy one to the other),
//   so both the Checkout Session and the Payment show it in the Stripe dashboard. A student purchase from the extension is always src 'ext_wall'.
//
// Demo attribution: a parent purchase may carry demoId ('demo-<uuid>', the landing-page demo's anonymous ID). It goes into the session
//   and Payment metadata as `demo` so the webhook can count the purchase against that demo user (events:u:<demoId>). An ID that does
//   not match DEMO_ID_RE is dropped silently: it never blocks a purchase.
//
// Requires env vars: STRIPE_SECRET_KEY, STRIPE_PRICE_MONTHLY, STRIPE_PRICE_SEMESTER, STRIPE_PRICE_YEARLY, SITE_URL (no trailing slash).
// Pass lengths live in entitlement.js (PASS_DAYS). The plan name travels to the webhook in the session metadata.
// SITE_URL must serve /thanks.html and /cancelled.html (plain static pages are enough).
// The Stripe API version is not pinned here, so the account's default version applies.

import Stripe from 'stripe';
import { guard } from './_lib/guard.js';
import { USER_ID_RE } from './_lib/entitlement.js';
import { currencyFor } from './_lib/pricing.js';
import { handlePlan } from './_lib/plan.js';
import { getOfferPromoId } from './_lib/offer.js';
import { handleCode } from './_lib/codes.js';
import { handleVisit, bumpAttr } from './_lib/attribution.js';
import { cleanAttr, coarseSource } from './_lib/attrtags.js';

const DEMO_ID_RE = /^demo-[A-Za-z0-9_-]{8,59}$/; // same shape breakdown.js and events.js accept for demo IDs (64 chars max)

let stripe;
function getStripe() {
  if (!stripe) {
    if (!process.env.STRIPE_SECRET_KEY) throw new Error('STRIPE_SECRET_KEY is not set');
    stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  }
  return stripe;
}

const PLANS = {
  monthly: { mode: 'payment', priceEnv: 'STRIPE_PRICE_MONTHLY' }, // replaced weekly; weekly is no longer sold (PASS_DAYS keeps it for existing buyers)
  semester: { mode: 'payment', priceEnv: 'STRIPE_PRICE_SEMESTER' },
  yearly: { mode: 'payment', priceEnv: 'STRIPE_PRICE_YEARLY' },
};

export default async function handler(req, res) {
  // Plan-status requests (action: 'plan') go to _lib/plan.js, before this route's own guard and its lower caps.
  if (req.body && req.body.action === 'plan') return handlePlan(req, res);
  if (req.body && (req.body.action === 'code' || req.body.action === 'redeem')) return handleCode(req, res);
  if (req.body && req.body.action === 'visit') return handleVisit(req, res);

  // A parent buying a code from the site (no install id). Only this path accepts the site's origin.
  const forParent = Boolean(req.body) && req.body.kind === 'code';

  // Guesses sized for a ~100-person beta: tune from real usage.
  if (!(await guard(req, res, { name: forParent ? 'checkout_code' : 'checkout', allowSite: forParent, ipDailyCap: 100, globalDailyCap: 2000 }))) return;

  const { userId, plan, currency: shownCurrency } = req.body || {};
  if (!forParent && (typeof userId !== 'string' || !USER_ID_RE.test(userId))) {
    return res.status(400).json({ error: 'Update StepSpark to the latest version and try again.' });
  }
  const cfg = typeof plan === 'string' ? PLANS[plan] : undefined;
  if (!cfg) return res.status(400).json({ error: 'Unknown plan' });
  // The currency the wall showed (from /api/plan (wantPrices)), so the charge matches. Older clients send none: the visitor's country decides.
  const currency = currencyFor(req, shownCurrency);

  const price = process.env[cfg.priceEnv];
  if (!price || !process.env.SITE_URL) {
    console.error('[checkout] missing env var:', !price ? cfg.priceEnv : 'SITE_URL');
    return res.status(500).json({ error: 'Internal server error' });
  }

  // Campaign tags: from the site for a parent purchase (re-cleaned here, never trusted); fixed for the extension's own wall.
  const attr = forParent ? cleanAttr(req.body.attr) : { src: 'ext_wall' };
  const demoId = forParent && typeof req.body.demoId === 'string' && DEMO_ID_RE.test(req.body.demoId) ? req.body.demoId : '';
  const metadata = forParent ? { plan, kind: 'code', ...attr, ...(demoId ? { demo: demoId } : {}) } : { plan, ...attr }; // the webhook reads plan, kind and demo; the rest is attribution

  try {
    // Founding-student discount: applied automatically while the offer is live ('' otherwise; never throws). Stripe does not allow
    // `discounts` together with allow_promotion_codes, so while it is applied other codes cannot be typed on the Stripe page.
    const promoId = await getOfferPromoId();
    const params = {
      mode: cfg.mode,
      line_items: [{ price, quantity: 1 }],
      currency, // 'usd' | 'cad': picks that amount from the Price's currency_options (the Price must have it)
      // Student purchase: client_reference_id maps the payment back to this install. Parent purchase: no install, so the
      // webhook mints a code instead (kind: 'code') and thanks.html shows it.
      ...(forParent ? {} : { client_reference_id: userId }),
      metadata, // the webhook reads the pass length from this
      payment_intent_data: { metadata }, // all plans are one-time payments; this puts the same tags on the Payment itself
      ...(promoId ? { discounts: [{ promotion_code: promoId }] } : { allow_promotion_codes: true }), // no live offer: promo and gift codes are entered on the Stripe page
      success_url: forParent
        ? `${process.env.SITE_URL}/thanks.html?session_id={CHECKOUT_SESSION_ID}` // Stripe fills in the placeholder
        : `${process.env.SITE_URL}/thanks.html`,
      cancel_url: `${process.env.SITE_URL}/cancelled.html`,
    };
    let session;
    try {
      session = await getStripe().checkout.sessions.create(params);
    } catch (err) {
      if (!promoId) throw err;
      // The founding code can run out between the lookup and now. Never block a purchase over it: retry at full price with manual codes allowed.
      console.warn('[checkout] founding discount rejected, retrying without it:', err.message);
      const { discounts, ...rest } = params;
      session = await getStripe().checkout.sessions.create({ ...rest, allow_promotion_codes: true });
    }
    await bumpAttr('checkout_started', coarseSource(attr)); // fails soft: never blocks the checkout
    return res.status(200).json({ url: session.url });
  } catch (err) {
    console.error('[checkout] session create failed:', err);
    return res.status(502).json({ error: 'Could not start checkout. Try again.' });
  }
}
