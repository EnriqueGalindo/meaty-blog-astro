// Meaty Blog Cloud Functions — subscribe endpoint (E2 / MEAT-29, hardened by
// E3 / MEAT-30).
//
// 1st-gen HTTPS function in us-central1 (co-located with Firestore, E1). Reached
// same-origin via the Firebase Hosting rewrite `/api/subscribe`, so there's no
// CORS. Writes subscribers with the Admin SDK (bypasses the deny-all rules).
//
// Anti-bot layers (E3), in order: honeypot → per-IP rate limit → email
// validation → reCAPTCHA v3 score → write. reCAPTCHA uses reCAPTCHA Enterprise
// `createAssessment`, authenticated by the function's own service account (ADC) —
// no secret key to manage. The runtime SA needs roles/recaptchaenterprise.agent.
const functions = require('firebase-functions/v1');
const admin = require('firebase-admin');
const { GoogleAuth } = require('google-auth-library');

admin.initializeApp();
const db = admin.firestore();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Rate limit: fixed window per client IP.
const RL_LIMIT = 5;
const RL_WINDOW_MS = 10 * 60 * 1000; // 10 minutes

// reCAPTCHA Enterprise (score-based / v3).
const RECAPTCHA_SITE_KEY = '6LdbrkEtAAAAAO2xnu-9eE1OObPHm4Q6Trj7PYIp'; // public site key — gitleaks:allow
const RECAPTCHA_MIN_SCORE = 0.5;
const PROJECT = process.env.GCLOUD_PROJECT || 'meatyblog';
const auth = new GoogleAuth({ scopes: 'https://www.googleapis.com/auth/cloud-platform' });

function clientIp(req) {
  // Behind Hosting → Fastly, the real client IP is the first x-forwarded-for hop.
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xff || req.ip || 'unknown';
}

// Returns true if this IP is over the limit for the current window.
async function isRateLimited(ip) {
  const window = Math.floor(Date.now() / RL_WINDOW_MS);
  const ref = db.collection('ratelimits').doc(`${ip}_${window}`);
  const count = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const next = (snap.exists ? snap.data().count || 0 : 0) + 1;
    tx.set(ref, {
      count: next,
      // TTL field — a Firestore TTL policy on `expireAt` reaps old counters.
      expireAt: admin.firestore.Timestamp.fromMillis((window + 2) * RL_WINDOW_MS),
    });
    return next;
  });
  return count > RL_LIMIT;
}

// Score a reCAPTCHA token via reCAPTCHA Enterprise createAssessment (auth via the
// function's service account). Fail-closed on any problem.
async function passesRecaptcha(token, ip) {
  if (!token) return false;
  try {
    const event = { token, siteKey: RECAPTCHA_SITE_KEY, expectedAction: 'subscribe' };
    if (ip && ip !== 'unknown') event.userIpAddress = ip;
    const client = await auth.getClient();
    const { data } = await client.request({
      url: `https://recaptchaenterprise.googleapis.com/v1/projects/${PROJECT}/assessments`,
      method: 'POST',
      data: { event },
    });
    const tp = data.tokenProperties || {};
    const score = (data.riskAnalysis && data.riskAnalysis.score) ?? 0;
    return tp.valid === true && tp.action === 'subscribe' && score >= RECAPTCHA_MIN_SCORE;
  } catch (err) {
    console.error('recaptcha: assessment failed', (err && err.message) || err);
    return false;
  }
}

exports.subscribe = functions
  .region('us-central1')
  .https.onRequest(async (req, res) => {
    if (req.method !== 'POST') {
      res.set('Allow', 'POST');
      return res.status(405).json({ ok: false, error: 'method_not_allowed' });
    }

    const body = req.body || {};

    // 1. Honeypot — a hidden field real users never fill. Silently "succeed"
    //    without writing so bots don't learn they were caught.
    if (typeof body.website === 'string' && body.website.trim() !== '') {
      return res.status(200).json({ ok: true });
    }

    const ip = clientIp(req);

    // 2. Rate limit per IP. Fail-open on infra errors so a Firestore hiccup
    //    never blocks legitimate signups.
    try {
      if (await isRateLimited(ip)) {
        return res.status(429).json({ ok: false, error: 'rate_limited' });
      }
    } catch (err) {
      console.error('ratelimit: check failed (allowing)', err);
    }

    // 3. Validate + normalize email (before reCAPTCHA, so garbage input doesn't
    //    burn a reCAPTCHA assessment).
    const email = (typeof body.email === 'string' ? body.email : '').trim().toLowerCase();
    const source =
      typeof body.source === 'string' && body.source.trim()
        ? body.source.trim().slice(0, 200)
        : 'unknown';
    if (!EMAIL_RE.test(email) || email.length > 254) {
      return res.status(400).json({ ok: false, error: 'invalid_email' });
    }

    // 4. reCAPTCHA v3 score gate.
    if (!(await passesRecaptcha(body.recaptchaToken, ip))) {
      return res.status(403).json({ ok: false, error: 'failed_captcha' });
    }

    // Write with dedupe (doc ID = normalized email; create() = idempotent).
    const ref = db.collection('subscribers').doc(email);
    const now = admin.firestore.FieldValue.serverTimestamp();
    try {
      await ref.create({
        email,
        status: 'confirmed',
        source,
        createdAt: now,
        consentAt: now,
      });
      return res.status(200).json({ ok: true });
    } catch (err) {
      if (err && err.code === 6) {
        return res.status(200).json({ ok: true, already: true });
      }
      console.error('subscribe: write failed', err);
      return res.status(500).json({ ok: false, error: 'internal' });
    }
  });
