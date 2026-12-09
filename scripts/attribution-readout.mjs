// scripts/attribution-readout.mjs
// Run locally: npm run attribution -- [days]      (default 30; same .env.local as readout.mjs)
// Prints, per source: visits, checkouts started, purchases, gifts, discounted purchases, revenue (cents) and codes redeemed, plus the
// rates between steps. Then looks at every code that has a source: bought -> redeemed -> the student completed at least one plan.
// Numbers come from stats:attr:<day> (see api/_lib/attribution.js). Redemptions are counted on the day they happen, so a short window
// can show more redemptions than purchases for a source. Use a window longer than the delay between buying and redeeming.

import { readFileSync } from 'node:fs';
import { Redis } from '@upstash/redis';
// Copied from api/_lib/attrtags.js so this script runs without importing from api/ (your package.json has no "type": "module",
// so Node would treat that .js file as CommonJS). If you change SOURCES or the matching there, change it here too.
const SOURCES = [
  'reddit', 'wall', 'avatar', 'ext_wall', 'fb', 'ig', 'tiktok', 'google', 'youtube', 'x', 'email',
  'direct', 'unknown', 'other',
];
const ALIASES = { facebook: 'fb', meta: 'fb', instagram: 'ig', yt: 'youtube', twitter: 'x', googleads: 'google', adwords: 'google' };
function cleanTag(v) {
  if (typeof v !== 'string') return '';
  return v.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}
function coarseSource(attr) {
  const a = attr && typeof attr === 'object' ? attr : {};
  const s = cleanTag(String(a.src || a.utm_source || ''));
  if (!s) return 'direct';
  const name = ALIASES[s] || s;
  if (SOURCES.includes(name)) return name;
  const head = ALIASES[name.split(/[-_]/)[0]] || name.split(/[-_]/)[0];
  return SOURCES.includes(head) && head !== 'direct' && head !== 'unknown' ? head : 'other';
}

try {
  for (const line of readFileSync(new URL('../.env.local', import.meta.url), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*"?([^"\n]*)"?\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
  }
} catch {}
const url = process.env.STUDBUD_INTEREST_KV_REST_API_URL;
const token = process.env.STUDBUD_INTEREST_KV_REST_API_TOKEN;
if (!url || !token) { console.error('Upstash env vars are not set (.env.local)'); process.exit(1); }
const redis = new Redis({ url, token });

const days = Math.min(Math.max(parseInt(process.argv[2], 10) || 30, 1), 400);
const keys = [];
for (let i = 0; i < days; i++) keys.push(`stats:attr:${new Date(Date.now() - i * 86400000).toISOString().slice(0, 10)}`);
const p = redis.pipeline();
keys.forEach((k) => p.hgetall(k));
const rows = await p.exec();

const METRICS = ['visit', 'checkout_started', 'purchase', 'gift', 'discounted', 'revenue_cad', 'revenue_usd', 'redeemed'];
const t = {}; // t[source][metric]
for (const row of rows) {
  for (const [field, val] of Object.entries(row || {})) {
    const i = field.indexOf(':');
    const metric = field.slice(0, i), source = field.slice(i + 1);
    (t[source] ||= {})[metric] = (t[source][metric] || 0) + Number(val);
  }
}
const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '-');
const out = Object.keys(t).sort((a, b) => SOURCES.indexOf(a) - SOURCES.indexOf(b)).map((s) => {
  const m = Object.fromEntries(METRICS.map((k) => [k, t[s][k] || 0]));
  return {
    source: s, visits: m.visit, checkouts: m.checkout_started, purchases: m.purchase, gifts: m.gift, discounted: m.discounted,
    cad_cents: m.revenue_cad, usd_cents: m.revenue_usd, redeemed: m.redeemed,
    'visit>checkout': pct(m.checkout_started, m.visit), 'checkout>purchase': pct(m.purchase + m.gift, m.checkout_started),
    'purchase>redeemed': pct(m.redeemed, m.purchase + m.gift),
  };
});
console.log(`Last ${days} days (UTC)`);
console.table(out);

// Code purchases by source, followed through to a completed plan. Scans code:* (small: one key per parent purchase).
const bySrc = {};
let cursor = 0;
do {
  const [next, found] = await redis.scan(cursor, { match: 'code:*', count: 200 });
  cursor = Number(next);
  if (found.length) {
    const q = redis.pipeline();
    found.forEach((k) => q.hgetall(k));
    const recs = await q.exec();
    const redeemed = [];
    recs.forEach((rec) => {
      if (!rec || !rec.plan || rec.void) return;
      const s = rec.src ? coarseSource({ src: String(rec.src) }) : 'unknown';
      const e = (bySrc[s] ||= { bought: 0, redeemed: 0, completedPlan: 0 });
      e.bought++;
      if (rec.by) { e.redeemed++; redeemed.push([s, String(rec.by)]); }
    });
    if (redeemed.length) {
      const q2 = redis.pipeline();
      redeemed.forEach(([, id]) => q2.hget(`events:u:${id}`, 'plan_completed'));
      const done = await q2.exec();
      done.forEach((n, i) => { if (Number(n) > 0) bySrc[redeemed[i][0]].completedPlan++; });
    }
  }
} while (cursor !== 0);
console.log('Parent-bought codes (all time), followed through to a completed plan');
console.table(Object.entries(bySrc).map(([source, e]) => ({ source, ...e, 'redeemed%': pct(e.redeemed, e.bought), 'completed%': pct(e.completedPlan, e.redeemed) })));
