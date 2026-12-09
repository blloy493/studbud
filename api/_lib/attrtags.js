// api/_lib/attrtags.js
// Pure helpers for campaign tags (no imports, so scripts/attribution-readout.mjs can use them too).
//
// A tag is whatever the link carried: ?src=reddit&utm_campaign=spring-2026. The site keeps the last tags it saw for 30 days and sends
// them with checkout. Never trust them: everything is re-cleaned here.
//   cleanAttr(raw)      -> { src, utm_source?, utm_medium?, utm_campaign?, utm_content?, utm_term? }
//                          each value lowercase, only a-z 0-9 _ -, at most 40 characters. src is always set ('direct' when the link had none).
//                          This is what goes into Stripe metadata (full detail, any campaign name).
//   coarseSource(attr)  -> one name from SOURCES (exact match, or the part before the first - or _: 'reddit-adhd' counts as reddit). The only form used in Redis keys, so a hand-edited link cannot create
//                          unlimited keys. An unlisted source is counted as 'other' (its full name is still in Stripe).
// To track a new channel as its own line in the readout, add its name to SOURCES.

export const SOURCES = [
  'reddit', 'wall', 'avatar', 'ext_wall', 'fb', 'ig', 'tiktok', 'google', 'youtube', 'x', 'email',
  'direct', 'unknown', 'other',
];
const ALIASES = { facebook: 'fb', meta: 'fb', instagram: 'ig', yt: 'youtube', twitter: 'x', googleads: 'google', adwords: 'google' };
const KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];

export function cleanTag(v) {
  if (typeof v !== 'string') return '';
  return v.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

export function cleanAttr(raw) {
  const a = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const k of KEYS) {
    const v = cleanTag(a[k]);
    if (v) out[k] = v;
  }
  out.src = cleanTag(a.src) || out.utm_source || 'direct';
  return out;
}

export function coarseSource(attr) {
  const a = attr && typeof attr === 'object' ? attr : {};
  const s = cleanTag(String(a.src || a.utm_source || ''));
  if (!s) return 'direct';
  const name = ALIASES[s] || s;
  if (SOURCES.includes(name)) return name;
  const head = ALIASES[name.split(/[-_]/)[0]] || name.split(/[-_]/)[0]; // 'reddit-adhd' and 'fb_spring' count as reddit and fb
  return SOURCES.includes(head) && head !== 'direct' && head !== 'unknown' ? head : 'other';
}
