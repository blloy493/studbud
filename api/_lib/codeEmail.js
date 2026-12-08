// api/_lib/codeEmail.js
// Emails a parent the pass code after a site purchase. The leading underscore keeps Vercel from deploying this file as a route.
// Called from stripe-webhook.js (onCodePurchase), right after the code is minted.
// Requires env vars: RESEND_API_KEY, SITE_URL (single origin, no trailing slash)
// Optional env var:  EMAIL_FROM  e.g. "StepSpark <hello@stepspark.io>" (must be on the domain verified in Resend)
//
// Failure handling (the webhook turns a throw into a 500, and Stripe then retries):
//   network error, timeout, Resend 429 or 5xx   throws, so Stripe retries.
//   missing RESEND_API_KEY, other Resend 4xx     logged, no throw. Retrying cannot fix these, and the parent still has the code
//                                                on thanks.html. Fix the config and use the Stripe dashboard's "resend event" if needed.
// Duplicate sends are prevented by the webhook's per-event dedupe and by the Idempotency-Key header below.

// Keep these two in step with thanks.html (STORE_URL, PLAN, messageFor). That page runs in the browser, so it keeps its own copy.
const STORE_URL = 'https://chromewebstore.google.com/detail/stepspark/hikcbklcpmfjpedokmefcffndjmbggnl';
const PLAN = { monthly: '1-month pass', semester: 'semester pass', yearly: '1-year pass' };

function studentMessage(code, plan) {
  return 'I got you a StepSpark ' + (PLAN[plan] || 'pass') + '. It breaks any assignment into small steps you follow one at a time.\n\n' +
    '1. Add StepSpark to Chrome: ' + STORE_URL + '\n' +
    '2. Open it on any page, choose "Have a code from a parent?" and enter: ' + code + '\n\n' +
    'Your pass starts when you enter the code.';
}

function emailBody(code, plan, sessionId) {
  const pageLink = process.env.SITE_URL ? `${process.env.SITE_URL}/thanks.html?session_id=${encodeURIComponent(sessionId)}` : '';
  return [
    'Thanks for buying StepSpark Pro for your student.',
    '',
    `Your code: ${code}  (${PLAN[plan] || 'pass'})`,
    '',
    'Forward this email to your student, or copy the message between the lines and send it to them.',
    '',
    '----------------------------------------',
    studentMessage(code, plan),
    '----------------------------------------',
    '',
    'The pass starts only when your student enters the code, not today.',
    ...(pageLink ? ['', `This code is also saved at: ${pageLink}`] : []),
    '',
    'Questions, or something looks wrong? Reply to this email.',
    '',
    'Here is to clearer assignments, one step at a time.',
    '- The StepSpark Team'
  ].join('\n');
}

// Returns { sent: true } or { sent: false, reason }. Throws only for failures a retry could fix.
export async function sendCodeEmail({ to, code, plan, sessionId }) {
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    console.error('[codeEmail] RESEND_API_KEY is not set; code email not sent for', sessionId);
    return { sent: false, reason: 'no_api_key' };
  }

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': `code-email-${sessionId}`, // a retry after a send that already succeeded cannot send a second email
    },
    body: JSON.stringify({
      from: process.env.EMAIL_FROM || 'StepSpark <hello@stepspark.io>',
      reply_to: 'support@stepspark.io',
      to,
      subject: 'Your StepSpark pass code',
      text: emailBody(code, plan, sessionId),
    }),
    signal: AbortSignal.timeout(8000),
  });

  if (res.ok) return { sent: true };

  const detail = await res.text().catch(() => '');
  if (res.status === 429 || res.status >= 500) throw new Error(`Resend ${res.status} (will retry): ${detail}`);
  console.error(`[codeEmail] Resend rejected the email (${res.status}) for ${sessionId}: ${detail}`);
  return { sent: false, reason: `resend_${res.status}` };
}
