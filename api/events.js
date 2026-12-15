// api/events.js
// Vercel serverless function. Deploy path: /api/events
// Records anonymous usage events to Upstash Redis so beta value can be measured.
// Stores ONLY: an anonymous install ID, event names, per-day activity flags, plan sizes and plan durations.
// It never receives assignment text, answers or any other student content.
//
// Redis layout (2-3 commands per event):
//   events:u:<anonId>  HASH  { <event name>: count, "d:YYYY-MM-DD": 1, steps_total: sum of plan sizes }
//   events:durations   LIST  seconds from plan creation to completion (latest 1000)

import { Redis } from '@upstash/redis';
import { guard } from './_lib/guard.js';

// Limit-wall funnel: use_yes | use_no (would you use it), then pay_no, or pay_<yes|maybe>_<lt3|3|5|8>
// (would you pay + the most per month). The pay answer is part of the price event name so the pair stays together.
// waitlist_join: the student submitted an email to /api/waitlist (the email itself is never sent here).
// stuck_open: the student clicked "I'm stuck on this step" (the click only; the help request itself is counted in stuck.js).
// intake_started: the student typed or pasted into the intake box (sent by newer clients). Funnel denominator for
// intake success = users with intake_started > 0; numerator = users with plan_created > 0. Count only, no text.
// abandon_<reason>: the student discarded a plan in progress and tapped a reason (abandon_skip = no reason given).
// `steps` on these events = steps already completed in that plan (0-100); summed into abandon_steps_done so
// abandon_steps_done / total abandon events = average steps done at discard. Counts only, no text.
// ask_expanded: the student opened the collapsed question text on a step card (0.1.3+). Count only.
// paste_opened: the student chose "Paste the text instead" on the intake screen (upload is the primary path). Count only.
// clarify_chip / clarify_text: one per answered clarify question, by how it was answered (tap-to-select chip vs typed text). Count only.
// mini_next: the student advanced a step with the check button on the minimized widget. Compare with step_completed to see
// how much of the step flow now happens minimized. Count only.
// widget_shown: the widget rendered for the first time that day on this install (client sends at most once per day).
// Daily active installs = users with widget_shown > 0 on a given d:YYYY-MM-DD. Compare with the Web Store user count. Count only.
// finish_*, upgrade_click and price_* are no longer sent by the extension; kept so older installs still record.
const PAY_EVENTS = ['pay_no'];
for (const answer of ['yes', 'maybe']) {
  for (const price of ['lt3', '3', '5', '8']) PAY_EVENTS.push(`pay_${answer}_${price}`);
}
const ABANDON_EVENTS = ['abandon_many', 'abandon_unclear', 'abandon_wrong', 'abandon_other_way', 'abandon_other', 'abandon_skip'];
// upload_*: document upload funnel (counts only, no filenames or content). upload_figures = a read that found at least
// one figure; upload_truncated = the document was longer than the text cap.
const UPLOAD_EVENTS = [
  'upload_started', 'upload_succeeded', 'upload_figures', 'upload_truncated',
  'upload_failed_too_large', 'upload_failed_unreadable', 'upload_failed_error',
];

// Paywall test (3 free successful uploads, then a hard wall). Counts only, no text.
// wall_shown: the paywall appeared at intake. wall_dismissed: the student closed it without opening checkout.
// wall_reason_*: optional one-tap "not now" reason (too expensive / would use a chatbot / don't need it yet / just trying).
// free_upload_1..3: the student's Nth successful free upload (sent by the client after a breakdown succeeds). The server-side
// counter in the entitlement check is the source of truth for the limit; these only show how many students reach each step.
// checkout_opened_<plan>: the student opened Stripe Checkout for that plan (this is the plan-selected signal). Current plans:
// monthly, semester, yearly. 'weekly' and 'group' are kept so older installs still record.
// checkout_completed: the extension detected the paid entitlement after checkout. This is client-detected and will
// under-count if the student closes the tab before it fires, so use the Stripe webhook records as the source of truth for purchases.
// wall_cta_self / wall_cta_ask: the student tapped "Upgrade for myself (18+)" or "Ask someone to upgrade" on the wall (clicks, so a student
// who goes back and forth is counted more than once; use installs with the event > 0 for people). checkout_opened_<plan> and
// parent_link_copied still mark the steps after each choice.
const WALL_EVENTS = [
  'wall_shown', 'wall_dismissed', 'wall_cta_self', 'wall_cta_ask',
  'wall_reason_too_expensive', 'wall_reason_chatbot', 'wall_reason_not_yet', 'wall_reason_trying',
];
const FREE_UPLOAD_EVENTS = ['free_upload_1', 'free_upload_2', 'free_upload_3'];
const BILLING_EVENTS = [
  ...WALL_EVENTS,
  ...FREE_UPLOAD_EVENTS,
  'checkout_opened_monthly', 'checkout_opened_semester', 'checkout_opened_yearly',
  'checkout_opened_weekly', 'checkout_opened_group', // legacy: weekly was replaced by monthly; kept so older installs still record
  'checkout_completed',
];

// Share plan (1.1.0): the student copied the plan checklist to the clipboard, from the header menu (menu) or from the
// finished screen (done). Counts only: the shared text is never sent here.
const SHARE_EVENTS = ['share_copied_menu', 'share_copied_done'];

// Parent handoff: parent_link_copied = the student tapped "Ask a parent" on the wall (the message is never sent here);
// code_field_opened = the student opened the "Have a code from a parent?" field. Redemptions are counted server-side
// (code_redeemed_<plan>, code_invalid, code_used in events:u:<userId>, and stats:codes for purchases), so they are not listed here.
const PARENT_EVENTS = ['parent_link_copied', 'code_field_opened'];

// Review prompt (completed-plan screen, replaces the first-plan feedback card): review_prompt_shown = rendered (once per page load),
// review_clicked = the student tapped "Leave a review" (the review itself cannot be observed), review_dismissed = "No thanks". Counts only.
const REVIEW_EVENTS = ['review_prompt_shown', 'review_clicked', 'review_dismissed'];

// Landing-page demo (index.html). The anonId is 'demo-<uuid>', so demo users are easy to filter from extension users.
// demo_limit_reached is NOT listed: breakdown.js counts it server-side (the student asked for a second plan after the one-plan limit).
// demo_started also carries `src` (traffic source, stored once per demo user). Counts only, no assignment text.
// demo_nudge_*: the install card that floats next to the plan after the student's 3rd "Done, next step" click.
// demo_nudge_shown = rendered (once per visitor), demo_nudge_click = tapped its install button (demo_cta_install also fires),
// demo_nudge_dismissed = closed it with the x. Compare demo_nudge_click with demo_nudge_shown for the nudge's click-through.
const DEMO_EVENTS = [
  'demo_started', 'demo_intake_submitted', 'demo_plan_created', 'demo_step_completed',
  'demo_plan_completed', 'demo_cta_install', 'demo_cta_buy',
  'demo_nudge_shown', 'demo_nudge_click', 'demo_nudge_dismissed',
];

const EVENTS = new Set([
  'plan_created', 'steps_added', 'step_completed', 'plan_completed', 'finish_yes', 'finish_no',
  'limit_hit', 'upgrade_click', 'price_3', 'price_5', 'price_8', 'price_none',
  'use_yes', 'use_no', 'waitlist_join', 'stuck_open', 'intake_started', 'ask_expanded',
  'paste_opened', 'clarify_chip', 'clarify_text', 'mini_next', 'widget_shown',
  ...PAY_EVENTS,
  ...ABANDON_EVENTS,
  ...UPLOAD_EVENTS,
  ...BILLING_EVENTS,
  ...SHARE_EVENTS,
  ...PARENT_EVENTS,
  ...REVIEW_EVENTS,
  ...DEMO_EVENTS,
]);
const ID_RE = /^[A-Za-z0-9-]{8,64}$/;

// Built lazily with the store's PREFIXED env var names (Redis.fromEnv() does not work here).
let redis;
function getRedis() {
  if (!redis) {
    const url = process.env.STUDBUD_INTEREST_KV_REST_API_URL;
    const token = process.env.STUDBUD_INTEREST_KV_REST_API_TOKEN;
    if (!url || !token) throw new Error('Upstash env vars are not set');
    redis = new Redis({ url, token });
  }
  return redis;
}

export default async function handler(req, res) {
  // allowSite: the landing-page demo sends demo_* events from the site origin. Extension requests are unaffected.
  if (!(await guard(req, res, { name: 'events', ipDailyCap: 5000, globalDailyCap: 20000, allowSite: true }))) return;

  const { anonId, name, elapsedSec, steps, src, variant } = req.body || {};
  if (typeof anonId !== 'string' || !ID_RE.test(anonId)) {
    return res.status(400).json({ error: 'Invalid anonId' });
  }
  if (typeof name !== 'string' || !EVENTS.has(name)) {
    return res.status(400).json({ error: 'Unknown event' });
  }

  try {
    const day = new Date().toISOString().slice(0, 10);
    const key = `events:u:${anonId}`;
    const p = getRedis().pipeline();
    // Sample-assignment runs of the demo are counted under <name>_sample so they do not mix with runs on the student's own assignment.
    p.hincrby(key, variant === 'sample' && name.startsWith('demo_') ? `${name}_sample` : name, 1);
    p.hset(key, { [`d:${day}`]: 1 }); // idempotent per-day flag -> active days = count of d:* fields
    // Traffic source of a demo user (utm_source or similar), set once. Lowercased, 1-32 chars of a-z 0-9 _ -.
    if (name === 'demo_started' && typeof src === 'string' && /^[a-z0-9_-]{1,32}$/i.test(src)) {
      p.hsetnx(key, 'src', src.toLowerCase());
    }
    // Plan size (optional; sent by 0.1.1+): steps at creation, plus steps_added when a worksheet question is
    // expanded into micro-steps. Older clients omit it, which is fine.
    // steps_total / plan_created = average steps per plan.
    if ((name === 'plan_created' || name === 'steps_added') && Number.isInteger(steps) && steps >= 1 && steps <= 100) {
      p.hincrby(key, 'steps_total', steps);
    }
    if (name.startsWith('abandon_') && Number.isInteger(steps) && steps >= 0 && steps <= 100) {
      p.hincrby(key, 'abandon_steps_done', steps);
    }
    if (name === 'plan_completed' && Number.isFinite(elapsedSec) && elapsedSec >= 0) {
      p.lpush('events:durations', Math.round(elapsedSec));
      p.ltrim('events:durations', 0, 999);
    }
    await p.exec();
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('Events endpoint error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
