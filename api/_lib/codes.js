// api/_lib/codes.js
// Parent-bought pass codes. Not a route of its own (the api/ folder is at the 12-function limit): api/checkout.js hands
// requests with action 'code' or 'redeem' to handleCode(), the same way it hands 'plan' to _lib/plan.js.
//
// Flow: a parent pays on the site (checkout.js, kind: 'code', no install id) -> stripe-webhook.js calls createCodeForSession()
// -> thanks.html?session_id=... asks for the code (action 'code') -> the student types it in the extension (action 'redeem')
// -> extendPass() starts the pass at redemption time.
//
// Request (action 'code', from the site):      { action: 'code', sessionId: 'cs_...' }
//   Response: { ready: false }  (the webhook has not run yet: the page polls)
//          or { ready: true, code: 'ABCD-EFGH', plan, redeemed: boolean }
// Request (action 'redeem', from the extension): { action: 'redeem', userId, code }
//   Response: { ok: true, plan, exp, already?: true }
//          or { ok: false, reason: 'invalid' | 'used' }   (HTTP 200: these are expected outcomes, not errors)
//   Malformed input is a 400; the per-install attempt cap and the IP caps are a 429.
//
// Redis layout:
//   code:<CODE>        HASH    { plan, sid: Stripe session id, created: ms, src: campaign source of the purchase (absent on older codes),
//                                by: userId (set once, at redemption), at: ms redeemed, void: 1 (set by hand) }
//   codesid:<sessionId> STRING  CODE (one code per checkout session; makes webhook retries harmless)
//   stats:codes        HASH    { created_<plan>, redeemed_<plan> } counters for the readout
// No email is stored: the parent's email stays in Stripe. To recover a lost code, find the payment in Stripe by email, copy the
// Checkout Session id, and GET codesid:<sessionId> in Upstash.
//
// Manual operations (Upstash console):
//   void an unredeemed code (refund):  HSET code:ABCDEFGH void 1
//   after a redeemed code is refunded: lower paid:<userId>.exp by hand (refunds are not automated, as for all passes)
//
// Why the first character is always a letter: the Upstash client JSON-parses string replies, so a code made only of digits or like
// "3E456789" would come back as a number. A leading letter can never parse as JSON, so codes always stay strings.

import { randomBytes } from 'node:crypto';
import { guardRequest, guardCaps, getRedis, withinUserCap } from './guard.js';
import { USER_ID_RE, PASS_DAYS, extendPass, paidUntil, recordServerEvent } from './entitlement.js';
import { bumpAttr } from './attribution.js';
import { coarseSource } from './attrtags.js';

const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ'; // 23: no I, L, O
const ALPHABET = LETTERS + '23456789'; // 31: no 0, 1
const CODE_RE = /^[A-HJKMNP-Z][A-HJKMNP-Z2-9]{7}$/;
const SESSION_RE = /^cs_(test|live)_[A-Za-z0-9]{8,200}$/;

const codeKey = (code) => `code:${code}`;
const sidKey = (sessionId) => `codesid:${sessionId}`;

// Uniform draw: bytes >= 248 (31 * 8) are skipped so there is no modulo bias.
function pick(chars) {
  const limit = 256 - (256 % chars.length);
  for (;;) {
    for (const b of randomBytes(16)) if (b < limit) return chars[b % chars.length];
  }
}

export function newCode() {
  let s = pick(LETTERS);
  while (s.length < 8) s += pick(ALPHABET);
  return s;
}

export const display = (code) => `${code.slice(0, 4)}-${code.slice(4)}`;

// What a student or parent types: any case, with or without the hyphen or spaces.
export const normalize = (input) => String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function redisOrThrow() {
  const r = getRedis();
  if (!r) throw new Error('Upstash env vars are not set');
  return r;
}

async function bump(r, field) {
  try {
    await r.hincrby('stats:codes', field, 1);
  } catch (err) {
    console.error('[codes] stat failed:', err);
  }
}

// Called by the webhook. Idempotent per checkout session: the same session always returns the same code. Throws on Redis errors so
// the webhook answers 500 and Stripe retries. src = the purchase's campaign source from the session metadata (optional): it is saved on
// the code so the redemption can be counted under the channel that produced the purchase.
export async function createCodeForSession(sessionId, plan, src) {
  if (!PASS_DAYS[plan]) throw new Error(`unknown pass plan: ${plan}`);
  const r = redisOrThrow();
  const existing = await r.get(sidKey(sessionId));
  if (existing) return String(existing);

  for (let i = 0; i < 5; i++) {
    const code = newCode();
    const claimed = await r.hsetnx(codeKey(code), 'plan', plan); // 1 = this code was free
    if (!claimed) continue;
    await r.hset(codeKey(code), { sid: sessionId, created: Date.now(), ...(typeof src === 'string' && src ? { src } : {}) });
    const won = await r.set(sidKey(sessionId), code, { nx: true });
    if (won) {
      await bump(r, `created_${plan}`);
      return code;
    }
    // A concurrent delivery for the same session got there first: drop this one and use theirs.
    await r.del(codeKey(code));
    return String(await r.get(sidKey(sessionId)));
  }
  throw new Error('could not generate a unique code');
}

async function lookup(req, res) {
  // The site (thanks.html) calls this, so site origins are allowed here and nowhere else except parent checkout.
  if (!(await guardRequest(req, res, 'code', { allowSite: true }))) return;
  // The page polls a few times while the webhook runs.
  if (!(await guardCaps(req, res, { name: 'code', ipDailyCap: 600, globalDailyCap: 10000 }))) return;

  const { sessionId } = req.body || {};
  if (typeof sessionId !== 'string' || !SESSION_RE.test(sessionId)) {
    return res.status(400).json({ error: 'Invalid session' });
  }
  try {
    const r = redisOrThrow();
    const code = await r.get(sidKey(sessionId));
    if (!code) return res.status(200).json({ ready: false });
    const rec = (await r.hgetall(codeKey(String(code)))) || {};
    return res.status(200).json({ ready: true, code: display(String(code)), plan: rec.plan, redeemed: Boolean(rec.by) });
  } catch (err) {
    console.error('[codes] lookup failed:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function redeem(req, res) {
  if (!(await guardRequest(req, res, 'redeem'))) return;
  // Generous per-IP caps: a school network can share one address. The per-install cap below is the brute-force limit.
  if (!(await guardCaps(req, res, { name: 'redeem', ipDailyCap: 300, globalDailyCap: 5000 }))) return;

  const { userId, code } = req.body || {};
  if (typeof userId !== 'string' || !USER_ID_RE.test(userId)) {
    return res.status(400).json({ error: 'Update StepSpark to the latest version and try again.' });
  }
  if (!(await withinUserCap('redeem', userId, 15))) {
    return res.status(429).json({ error: 'Too many attempts today. Try again tomorrow.', limit: true });
  }

  const c = normalize(code);
  if (!CODE_RE.test(c)) {
    await recordServerEvent(userId, 'code_invalid');
    return res.status(200).json({ ok: false, reason: 'invalid' });
  }

  try {
    const r = redisOrThrow();
    const key = codeKey(c);
    const rec = await r.hgetall(key);
    if (!rec || !rec.plan || rec.void) {
      await recordServerEvent(userId, 'code_invalid');
      return res.status(200).json({ ok: false, reason: 'invalid' });
    }
    if (rec.by) return await alreadyRedeemed(res, userId, rec);

    // Single-use claim: HSETNX on the 'by' field succeeds for exactly one caller.
    const won = await r.hsetnx(key, 'by', userId);
    if (!won) return await alreadyRedeemed(res, userId, (await r.hgetall(key)) || {});

    const plan = String(rec.plan);
    let exp;
    try {
      exp = await extendPass(userId, plan);
    } catch (err) {
      await r.hdel(key, 'by').catch(() => {}); // give the code back: the student got nothing
      throw err;
    }
    await r.hset(key, { at: Date.now() });
    await bump(r, `redeemed_${plan}`);
    await bumpAttr('redeemed', rec.src ? coarseSource({ src: String(rec.src) }) : 'unknown'); // fails soft
    await recordServerEvent(userId, `code_redeemed_${plan}`);
    return res.status(200).json({ ok: true, plan, exp });
  } catch (err) {
    console.error('[codes] redeem failed:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

// The same install entering its own code again (a double tap, a retry after a dropped response) is a success, not an error,
// and does not extend the pass a second time.
async function alreadyRedeemed(res, userId, rec) {
  if (String(rec.by) === userId) {
    return res.status(200).json({ ok: true, plan: String(rec.plan), exp: await paidUntil(userId), already: true });
  }
  await recordServerEvent(userId, 'code_used');
  return res.status(200).json({ ok: false, reason: 'used' });
}

export async function handleCode(req, res) {
  const action = req.body && req.body.action;
  if (action === 'code') return lookup(req, res);
  if (action === 'redeem') return redeem(req, res);
  return res.status(400).json({ error: 'Unknown action' });
}
