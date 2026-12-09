// api/_lib/attribution.js
// Where visitors and buyers come from. Not a route (the api/ folder is at the 12-function limit): api/checkout.js hands requests with
// action 'visit' to handleVisit(), like 'plan' and 'code'. Tag cleaning lives in attrtags.js.
//
// Request (action 'visit', from the site, at most once per browser session): { action: 'visit', attr: { src, utm_* } }
//   Response: { ok: true }. Counts one visit for the coarse source. Nothing identifies the visitor.
//
// Redis layout: one HASH per UTC day, stats:attr:YYYY-MM-DD, deleted after about 13 months. Fields are <metric>:<source>:
//   visit               a landing-page session
//   checkout_started    a Stripe Checkout session was created (parent purchase from the site, or student purchase from the extension)
//   purchase            a paid checkout completed (amount_total > 0)
//   gift                a $0 checkout completed (promo or gift code)
//   discounted          a paid checkout that used a discount code (the founding offer counts here)
//   revenue_cad / revenue_usd   amount_total in cents, summed (after discounts)
//   redeemed            a parent-bought code was entered by a student (counted on the day of redemption, by the source of the purchase)
// Everything here fails soft: a Redis problem is logged and never blocks checkout, a webhook or a visit.
// The full, uncoarsened tags travel in the Stripe session and payment metadata; search them in the Stripe dashboard with
// metadata['src']:'reddit' or metadata['utm_campaign']:'spring-2026'.

import { guard, getRedis } from './guard.js';
import { cleanAttr, coarseSource } from './attrtags.js';

const TTL_SECONDS = 60 * 60 * 24 * 400;
const dayKey = () => `stats:attr:${new Date().toISOString().slice(0, 10)}`;

export async function bumpAttr(metric, source, n = 1) {
  try {
    const r = getRedis();
    if (!r) return;
    const key = dayKey();
    const p = r.pipeline();
    p.hincrby(key, `${metric}:${source}`, n);
    p.expire(key, TTL_SECONDS);
    await p.exec();
  } catch (err) {
    console.error('[attribution] counter failed:', metric, err);
  }
}

// Called by the Stripe webhook once per completed pass checkout (after the code email, so a retry cannot count twice).
export async function recordPurchase(session) {
  try {
    const r = getRedis();
    if (!r) return;
    const source = coarseSource({ src: session.metadata && session.metadata.src });
    const gift = session.amount_total === 0;
    const key = dayKey();
    const p = r.pipeline();
    p.hincrby(key, `${gift ? 'gift' : 'purchase'}:${source}`, 1);
    if (!gift) {
      const cur = String(session.currency || '').toLowerCase();
      if ((cur === 'cad' || cur === 'usd') && Number.isInteger(session.amount_total)) {
        p.hincrby(key, `revenue_${cur}:${source}`, session.amount_total);
      }
      if (session.total_details && session.total_details.amount_discount > 0) p.hincrby(key, `discounted:${source}`, 1);
    }
    p.expire(key, TTL_SECONDS);
    await p.exec();
  } catch (err) {
    console.error('[attribution] purchase record failed:', err);
  }
}

export async function handleVisit(req, res) {
  if (!(await guard(req, res, { name: 'visit', allowSite: true, ipDailyCap: 300, globalDailyCap: 20000 }))) return;
  await bumpAttr('visit', coarseSource(cleanAttr(req.body && req.body.attr)));
  return res.status(200).json({ ok: true });
}
