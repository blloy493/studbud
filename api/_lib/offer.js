// api/_lib/offer.js
// Status of the "founding student" discount. Not a route (the api/ folder is at the 12-function limit); plan.js calls getOffer().
// The Stripe promotion code is the single source of truth for the limit: create it with max_redemptions (currently 20).
// Returns { live: true, code, percent, limit } while the offer can still be used, otherwise { live: false }.
// Fails closed: if Stripe cannot be read, or the promotion code has no redemption cap, the offer is reported as not live,
// so the site and the extension never advertise a limit that is not being enforced.
//
// ASSUMPTION: the secret key env var is STRIPE_SECRET_KEY. If pricing.js reads a different name, change KEY_ENV.

const CODE = 'FOUNDING50';
const PERCENT = 50; // display only. Keep equal to the percent_off on the Stripe coupon behind CODE.
const KEY_ENV = 'STRIPE_SECRET_KEY';
const TTL_MS = 60 * 1000; // per-instance cache; the count can lag by up to a minute

let cache = { at: 0, value: null };

export async function getOffer() {
  const now = Date.now();
  if (cache.value && now - cache.at < TTL_MS) return cache.value;
  try {
    const key = process.env[KEY_ENV];
    if (!key) throw new Error(KEY_ENV + ' is not set');
    const r = await fetch('https://api.stripe.com/v1/promotion_codes?limit=1&code=' + encodeURIComponent(CODE), {
      headers: { Authorization: 'Bearer ' + key },
    });
    if (!r.ok) throw new Error('Stripe responded ' + r.status);
    const pc = ((await r.json()).data || [])[0];
    const max = pc ? pc.max_redemptions : null;
    const mode = /^(sk|rk)_live_/.test(key) ? 'live' : 'test';
    // Why the offer is not live, written to the function log (never sent to the browser). Empty = live.
    const why = !pc ? `no promotion code "${CODE}" found in Stripe ${mode} mode (is it created in this mode, and is the customer-facing code exactly ${CODE}?)`
      : pc.active !== true ? 'the promotion code is inactive'
      : !(Number.isInteger(max) && max > 0) ? 'the promotion code has no max_redemptions set' // no cap = do not advertise "limited to N"
      : pc.times_redeemed >= max ? `all ${max} redemptions are used`
      : pc.expires_at && pc.expires_at * 1000 <= now ? 'the promotion code has expired'
      : pc.coupon && pc.coupon.valid === false ? 'the underlying coupon is not valid'
      : '';
    const live = why === '';
    if (!live) console.warn('[offer] not live:', why);
    const value = live ? { live: true, code: CODE, percent: PERCENT, limit: max } : { live: false };
    cache = { at: now, value };
    return value;
  } catch (err) {
    console.error('[offer] lookup failed:', err);
    return { live: false };
  }
}
