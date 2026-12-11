// api/stripe-webhook.js
// Vercel serverless function. Deploy path: /api/stripe-webhook
// Called by Stripe, not by the extension, so guard() (Origin check) is NOT used. The signature check replaces it.
// Requires env vars: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET.
//
// Events to enable on the webhook endpoint (nothing else is handled):
//   checkout.session.completed   a pass purchase (monthly / semester / yearly; weekly only for old sessions), including $0 promo-code checkouts.
//                                A session with metadata.kind === 'code' is a parent purchase: it mints a code (see _lib/codes.js) instead of granting a pass.
//                                It also emails the code to the buyer (see _lib/codeEmail.js). Needs RESEND_API_KEY; optional EMAIL_FROM.
//   invoice.paid                 subscription renewals only (billing_reason === 'subscription_cycle')
//   customer.subscription.deleted  subscription ended (immediate cancel, or period end after a scheduled cancel)
// A scheduled cancel needs no handling: access simply stops at the stored period end.
// invoice.paid and customer.subscription.deleted only matter for installs that bought the old recurring monthly subscription (the new monthly plan is a one-time 30-day pass); passes are one-time payments.
// Refunds and disputes are NOT handled: do those by hand for now.
// Demo attribution: a parent purchase made after using the landing-page demo carries metadata.demo ('demo-<uuid>'); it is counted in
// events:u:<demoId> as demo_purchase_<plan> (or demo_gift_<plan> for a $0 checkout).
// Attribution: checkout.js puts src / utm_* in the session metadata. Each completed pass checkout is counted once per source in
// stats:attr:<day> (see _lib/attribution.js), and a code purchase saves its src on the code record so a redemption can be tied back.

import Stripe from 'stripe';
import { getRedis } from './_lib/guard.js';
import { USER_ID_RE, PASS_DAYS, grantUntil, extendPass, endNow, userIdForCustomer, recordServerEvent } from './_lib/entitlement.js';
import { createCodeForSession, display } from './_lib/codes.js';
import { sendCodeEmail } from './_lib/codeEmail.js';
import { recordPurchase } from './_lib/attribution.js';

const DEMO_ID_RE = /^demo-[A-Za-z0-9_-]{8,59}$/; // same check as checkout.js: metadata is re-validated before it is used as a Redis key

// Stripe's signature is computed over the unparsed body, so Vercel's body parsing must be off.
// Verify this works on your project in test mode (the Stripe CLI `stripe listen` + `stripe trigger` is enough).
export const config = { api: { bodyParser: false } };

let stripe;
function getStripe() {
  if (!stripe) stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  return stripe;
}

async function rawBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
  return Buffer.concat(chunks);
}

// The subscription's paid-through time in seconds. Newer Stripe API versions keep it on the subscription item,
// older ones on the subscription itself, so both are read.
function periodEnd(sub) {
  return (sub.items && sub.items.data && sub.items.data[0] && sub.items.data[0].current_period_end) || sub.current_period_end;
}

// A parent bought a pass for a student: mint the code the thanks page will show. Idempotent per session, so a retry is harmless.
async function onCodePurchase(session) {
  if (session.payment_status !== 'paid' && session.payment_status !== 'no_payment_required') return; // not paid yet
  const plan = session.metadata && session.metadata.plan;
  if (!PASS_DAYS[plan]) throw new Error(`unknown pass plan "${plan}" on code session ${session.id}`); // 500: visible in Stripe's failed-webhook list
  const code = await createCodeForSession(session.id, plan, session.metadata && session.metadata.src); // the raw 8-character code; display() adds the hyphen the thanks page shows

  // Email the code to the buyer. The thanks page also shows it, so a missing address or a permanent email failure is not fatal.
  // A 100%-off promo checkout may collect no email: skip quietly (a throw here would make Stripe retry something that cannot succeed).
  const to = session.customer_details && session.customer_details.email;
  if (!to) {
    console.warn('[stripe-webhook] code purchase with no email, not emailed:', session.id);
  } else {
    // Awaited on purpose: a serverless function can be frozen once the response is sent, which would drop an un-awaited request.
    // A thrown error (network, Resend 429/5xx) reaches the handler's catch below: 500, and Stripe retries. Minting above is idempotent.
    await sendCodeEmail({ to, code: display(code), plan, sessionId: session.id });
  }
  // Counted last, after anything that can throw, so a retry cannot count the purchase twice. Fails soft.
  const demoId = session.metadata && session.metadata.demo;
  if (typeof demoId === 'string' && DEMO_ID_RE.test(demoId)) {
    await recordServerEvent(demoId, session.amount_total === 0 ? `demo_gift_${plan}` : `demo_purchase_${plan}`);
  }
  await recordPurchase(session);
}

async function onCheckoutCompleted(session) {
  if (session.metadata && session.metadata.kind === 'code') return onCodePurchase(session);
  const userId = session.client_reference_id;
  if (typeof userId !== 'string' || !USER_ID_RE.test(userId)) {
    console.error('[stripe-webhook] checkout without a valid client_reference_id:', session.id);
    return;
  }
  if (session.payment_status !== 'paid' && session.payment_status !== 'no_payment_required') return; // not paid yet
  const customerId = typeof session.customer === 'string' ? session.customer : undefined;

  if (session.mode === 'payment') {
    // The plan comes from the metadata checkout.js sets. Sessions created before the pass plans shipped have none and were semester passes.
    const plan = (session.metadata && session.metadata.plan) || 'semester';
    if (!PASS_DAYS[plan]) throw new Error(`unknown pass plan "${plan}" on session ${session.id}`); // 500: visible in Stripe's failed-webhook list
    await extendPass(userId, plan, customerId);
    // $0 checkouts (promo and gift codes) are counted apart from purchases so the purchase funnel stays clean.
    // Stripe reports payment_status 'paid' for a fully discounted payment-mode session, so the total after discounts is what identifies it.
    await recordServerEvent(userId, session.amount_total === 0 ? `gift_redeemed_${plan}` : `purchase_completed_${plan}`);
    await recordPurchase(session); // per-source counters (src is 'ext_wall' for purchases from the extension); fails soft
  } else if (session.mode === 'subscription') {
    const sub = await getStripe().subscriptions.retrieve(session.subscription);
    const end = periodEnd(sub);
    if (!end) throw new Error(`no period end on subscription ${sub.id}`);
    await grantUntil(userId, { exp: end * 1000, plan: 'monthly', customerId });
  }
}

async function onInvoicePaid(invoice) {
  if (invoice.billing_reason !== 'subscription_cycle') return; // the first invoice is covered by checkout.session.completed
  const customerId = typeof invoice.customer === 'string' ? invoice.customer : undefined;
  const userId = customerId && (await userIdForCustomer(customerId));
  if (!userId) throw new Error(`no install mapped to customer ${customerId}`); // 500 -> Stripe retries
  const line = invoice.lines && invoice.lines.data && invoice.lines.data[0];
  if (!line || !line.period || !line.period.end) throw new Error(`no period on invoice ${invoice.id}`);
  await grantUntil(userId, { exp: line.period.end * 1000, plan: 'monthly', customerId });
}

async function onSubscriptionDeleted(sub) {
  const customerId = typeof sub.customer === 'string' ? sub.customer : undefined;
  const userId = (sub.metadata && sub.metadata.userId) || (customerId && (await userIdForCustomer(customerId)));
  if (!userId) throw new Error(`no install mapped to subscription ${sub.id}`);
  await endNow(userId);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  let event;
  try {
    const sig = req.headers['stripe-signature'];
    event = getStripe().webhooks.constructEvent(await rawBody(req), sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.warn('[stripe-webhook] signature check failed:', err.message);
    return res.status(400).json({ error: 'Bad signature' });
  }

  // Stripe retries and can deliver an event twice. extendPass adds time, so a repeat would double it: dedupe by event id.
  const r = getRedis();
  const dedupeKey = `stripe:evt:${event.id}`;
  if (r) {
    const fresh = await r.set(dedupeKey, 1, { nx: true, ex: 60 * 60 * 24 * 7 });
    if (!fresh) return res.status(200).json({ duplicate: true });
  }

  try {
    if (event.type === 'checkout.session.completed') await onCheckoutCompleted(event.data.object);
    else if (event.type === 'invoice.paid') await onInvoicePaid(event.data.object);
    else if (event.type === 'customer.subscription.deleted') await onSubscriptionDeleted(event.data.object);
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('[stripe-webhook] handler failed:', event.type, err);
    if (r) await r.del(dedupeKey).catch(() => {}); // let Stripe's retry run it again
    return res.status(500).json({ error: 'Internal server error' });
  }
}
