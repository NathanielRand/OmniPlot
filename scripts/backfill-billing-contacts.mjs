// One-time migration for the financial-notices work. Financial emails (upcoming
// charge, failed payment, receipts, cancellations, refunds) are mandatory and
// must reach EVERY user, so this makes sure each account has a reachable
// address and a clean billing/notification record.
//
// What it does, per user:
//   1. Reachable email — if neither `billingEmail` nor `email` is a valid
//      address, takes it from Firebase Auth (phone-only sign-ins and early
//      accounts often lack one on the profile), and with --stripe falls back to
//      the Stripe customer's email. Writes `email` (+ `billingEmail` if unset).
//   2. Notification prefs — seeds `notificationPrefs` with defaults where
//      missing (the settings toggles were never persisted before), and drops
//      any financial keys that may have been written (those can't be disabled).
//   3. Stale subscription state — a canceled/unpaid/expired subscription that
//      still carries `cancelAtPeriodEnd: true` or a future `currentPeriodEnd`
//      made the UI say "Cancels on <date>" for a plan that's already gone.
//      Clears both.
// And per org (only with --stripe, read-only against Stripe):
//   4. Seeds `cancelAtPeriodEnd` from the live subscription (cancellations made
//      in the Billing Portal were never recorded on orgs).
//
// Users that still have no address anywhere are listed at the end — they can't
// be emailed and rely on the in-app billing banner.
//
// DRY RUN by default: prints what it would change and writes nothing.
//   node --env-file .env scripts/backfill-billing-contacts.mjs            # dry run
//   node --env-file .env scripts/backfill-billing-contacts.mjs --apply    # write
//   add --stripe to also consult Stripe (uses STRIPE_SECRET_KEY, read-only calls)
//
// NOTE: .env here holds a LIVE Stripe key. Read the dry-run output before --apply.
import { cert, initializeApp, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

const APPLY = process.argv.includes('--apply');
const USE_STRIPE = process.argv.includes('--stripe');

if (!getApps().length) {
  initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)) });
}
const db = getFirestore();
const auth = getAuth();

let stripe = null;
let stripeOpts = {};
if (USE_STRIPE) {
  const { default: Stripe } = await import('stripe');
  stripe = new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2026-04-22.dahlia' });
  const acct = (process.env.STRIPE_CONNECTED_ACCOUNT_ID ?? '').trim();
  if (!/^acct_[A-Za-z0-9]+$/.test(acct)) throw new Error('STRIPE_CONNECTED_ACCOUNT_ID missing/malformed — refusing to query the platform account.');
  stripeOpts = { stripeAccount: acct };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const valid = (e) => typeof e === 'string' && EMAIL_RE.test(e.trim());
const TERMINAL = new Set(['canceled', 'unpaid', 'incomplete_expired']);
const PREF_DEFAULTS = { jobComplete: true, jobFailed: true, usageWarning: true, changelog: true, newsletter: false };

const counts = { users: 0, emailFromAuth: 0, emailFromStripe: 0, prefsSeeded: 0, staleCleared: 0, orgsSeeded: 0 };
const unreachable = [];
let pending = db.batch();
let pendingOps = 0;

async function write(ref, data) {
  if (!APPLY) return;
  pending.set(ref, data, { merge: true });
  if (++pendingOps >= 400) { await pending.commit(); pending = db.batch(); pendingOps = 0; }
}

const usersSnap = await db.collection('users').get();
console.log(`${APPLY ? 'APPLYING' : 'DRY RUN'}: checking ${usersSnap.size} users${USE_STRIPE ? ' (+Stripe)' : ''}.`);

for (const doc of usersSnap.docs) {
  counts.users++;
  const u = doc.data();
  const patch = {};

  // 1. reachable email
  if (!valid(u.billingEmail) && !valid(u.email)) {
    let found = null;
    try { const a = await auth.getUser(doc.id); if (valid(a.email)) { found = a.email.trim(); counts.emailFromAuth++; } } catch { /* no auth record */ }
    if (!found && stripe && u.subscription?.stripeCustomerId) {
      try {
        const c = await stripe.customers.retrieve(u.subscription.stripeCustomerId, {}, stripeOpts);
        if (!c.deleted && valid(c.email)) { found = c.email.trim(); counts.emailFromStripe++; }
      } catch { /* customer gone */ }
    }
    if (found) {
      patch.email = found;
      if (!valid(u.billingEmail)) patch.billingEmail = found;
    } else {
      unreachable.push({ uid: doc.id, tier: u.tier ?? 'free', status: u.subscription?.status ?? null, phone: !!u.phone });
    }
  }

  // 2. notification prefs (optional keys only; financial notices can't be configured)
  const existing = u.notificationPrefs;
  const clean = { ...PREF_DEFAULTS };
  if (existing && typeof existing === 'object') {
    for (const k of Object.keys(PREF_DEFAULTS)) if (typeof existing[k] === 'boolean') clean[k] = existing[k];
  }
  // Compare by value, not key order: Firestore returns map keys sorted.
  const same = existing && typeof existing === 'object'
    && Object.keys(existing).length === Object.keys(clean).length
    && Object.keys(clean).every((k) => existing[k] === clean[k]);
  if (!same) { patch.notificationPrefs = clean; counts.prefsSeeded++; }

  // 3. stale terminal subscription state
  const sub = u.subscription;
  if (sub && TERMINAL.has(sub.status) && (sub.cancelAtPeriodEnd || sub.currentPeriodEnd)) {
    patch.subscription = { cancelAtPeriodEnd: false, currentPeriodEnd: null };
    counts.staleCleared++;
  }

  if (Object.keys(patch).length) {
    console.log(`  users/${doc.id}: ${Object.keys(patch).join(', ')}`);
    await write(doc.ref, patch);
  }
}

// 4. orgs (needs Stripe)
if (stripe) {
  const orgs = await db.collection('orgs').get();
  for (const o of orgs.docs) {
    const d = o.data();
    if (!d.stripeSubscriptionId || d.cancelAtPeriodEnd !== undefined) continue;
    try {
      const s = await stripe.subscriptions.retrieve(d.stripeSubscriptionId, {}, stripeOpts);
      const scheduled = !!s.cancel_at_period_end || s.cancel_at != null;
      console.log(`  orgs/${o.id}: cancelAtPeriodEnd=${scheduled}`);
      await write(o.ref, { cancelAtPeriodEnd: scheduled });
      counts.orgsSeeded++;
    } catch (e) { console.warn(`  orgs/${o.id}: could not read subscription (${e.message})`); }
  }
}

if (APPLY && pendingOps) await pending.commit();

console.log('\nSummary', counts);
if (unreachable.length) {
  console.log(`\n${unreachable.length} user(s) have NO email anywhere (in-app banner only):`);
  for (const r of unreachable) console.log(`  ${r.uid}  tier=${r.tier} sub=${r.status ?? '-'}${r.phone ? ' phone-signin' : ''}`);
  const paying = unreachable.filter((r) => r.status && r.status !== 'canceled');
  if (paying.length) console.log(`  ⚠ ${paying.length} of these have a subscription — worth reaching out manually.`);
}
if (!APPLY) console.log('\nDry run only — re-run with --apply to write.');
