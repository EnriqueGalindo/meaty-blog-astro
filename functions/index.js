// Meaty Blog Cloud Functions — subscribe endpoint (E2 / MEAT-29).
//
// 1st-gen HTTPS function in us-central1 (co-located with Firestore, E1). Reached
// same-origin via the Firebase Hosting rewrite `/api/subscribe`, so there's no
// CORS. Writes subscribers with the Admin SDK, which bypasses the deny-all rules.
//
// Why 1st-gen: the org enforces domain-restricted sharing; the project's DRS was
// relaxed so `allUsers` can invoke this endpoint (a public subscribe form needs
// anonymous access). See MEAT-29 for the org-policy history.
//
// Scope: accept a subscribe, validate + normalize the email, and write it once
// (dedupe on the doc ID). Spam/rate-limiting is E3; the form UI is E4; double
// opt-in + sending is E5.
const functions = require('firebase-functions/v1');
const admin = require('firebase-admin');

admin.initializeApp();
const db = admin.firestore();

// Pragmatic email check (not RFC-perfect on purpose): one @, a dot in the domain,
// no whitespace. Real validation is "can we deliver to it", which is E5's concern.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

exports.subscribe = functions
  .region('us-central1')
  .https.onRequest(async (req, res) => {
    if (req.method !== 'POST') {
      res.set('Allow', 'POST');
      return res.status(405).json({ ok: false, error: 'method_not_allowed' });
    }

    const body = req.body || {};
    const email = (typeof body.email === 'string' ? body.email : '').trim().toLowerCase();
    // `source` is part of the consent record (which form/page); clamp + default.
    const source =
      typeof body.source === 'string' && body.source.trim()
        ? body.source.trim().slice(0, 200)
        : 'unknown';

    if (!EMAIL_RE.test(email) || email.length > 254) {
      return res.status(400).json({ ok: false, error: 'invalid_email' });
    }

    // Doc ID = normalized email → natural dedupe. `create()` fails if it already
    // exists (gRPC ALREADY_EXISTS = code 6), which we treat as an idempotent
    // success so re-subscribing is a no-op and never leaks "you're already on
    // the list" as a distinct signal.
    const ref = db.collection('subscribers').doc(email);
    const now = admin.firestore.FieldValue.serverTimestamp();
    try {
      await ref.create({
        email,
        status: 'confirmed', // single opt-in (collect-only MVP); E5 adds double opt-in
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
