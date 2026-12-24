import type Stripe from 'stripe';
import { FieldValue } from 'firebase-admin/firestore';
import { getAdminAuth, getAdminDb } from '$lib/server/firebase-admin';
import { stripe, connectedAccount } from '$lib/server/stripe';
import { logServerError } from '$lib/server/log-error';
import type { FinancialNoticeKind } from '$lib/billing-notices';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const valid = (e: unknown): e is string => typeof e === 'string' && EMAIL_RE.test(e.trim());

export interface BillingRecipient {
	email: string;
	name: string;
}

/**
 * Where a financial notice for this user goes. Financial notices must reach
 * everyone, including accounts that signed in by phone or whose profile never
 * stored an email, so this walks every place an address can live:
 * saved billing email → login email → Firebase Auth → the Stripe customer.
 * A fallback hit is written back to the profile so the next lookup is local.
 * Returns null only when no address exists anywhere (the in-app banner still
 * covers those users).
 */
export async function resolveBillingRecipient(uid: string, customerHint?: string | null): Promise<BillingRecipient | null> {
	const db = getAdminDb();
	const data = (await db.doc(`users/${uid}`).get()).data() ?? {};
	const name: string = data.displayName ?? '';

	if (valid(data.billingEmail)) return { email: data.billingEmail.trim(), name };
	if (valid(data.email)) return { email: data.email.trim(), name };

	let found: string | null = null;
	try {
		const authUser = await getAdminAuth().getUser(uid);
		if (valid(authUser.email)) found = authUser.email.trim();
	} catch { /* no auth record — try Stripe */ }

	if (!found) {
		const customerId = customerHint ?? data.subscription?.stripeCustomerId ?? null;
		if (customerId) {
			try {
				const c = await stripe.customers.retrieve(customerId, {}, connectedAccount);
				if (!('deleted' in c) && valid(c.email)) found = c.email.trim();
			} catch { /* give up */ }
		}
	}

	if (!found) return null;
	// update(), not set(merge): a deleted account must not be re-created as a ghost profile.
	await db.doc(`users/${uid}`).update({ email: found }).catch(() => {});
	return { email: found, name };
}

/** Teams: the notice goes to the org owner. */
export async function resolveOrgRecipient(orgId: string): Promise<{ recipient: BillingRecipient | null; ownerId: string | null }> {
	const org = (await getAdminDb().doc(`orgs/${orgId}`).get()).data();
	const ownerId: string | null = org?.ownerId ?? null;
	if (!ownerId) return { recipient: null, ownerId: null };
	return { recipient: await resolveBillingRecipient(ownerId, org?.stripeCustomerId ?? null), ownerId };
}

/**
 * Sends one financial notice at most once per `key` (a Stripe event/invoice
 * id + kind), safe under webhook redelivery. The claim is a Firestore
 * `create()` so concurrent deliveries can't both send. A failed send releases
 * the claim and is logged (never thrown — the subscription sync that
 * triggered it must still succeed).
 *
 * Preferences are intentionally NOT consulted: financial notices are
 * mandatory.
 */
export async function sendFinancialNotice(opts: {
	kind: FinancialNoticeKind;
	key: string;
	uid?: string | null;
	orgId?: string | null;
	customerId?: string | null;
	send: (to: string, name: string) => Promise<void>;
}): Promise<'sent' | 'duplicate' | 'no_recipient' | 'rejected' | 'failed'> {
	const ref = getAdminDb().doc(`billingNotices/${opts.key.replace(/\//g, '_')}`);
	try {
		await ref.create({ kind: opts.kind, uid: opts.uid ?? null, orgId: opts.orgId ?? null, claimedAt: FieldValue.serverTimestamp() });
	} catch (e) {
		if ((e as { code?: number }).code === 6) return 'duplicate'; // ALREADY_EXISTS
		await logServerError(e, { source: 'webhook', route: `billing-notice:${opts.kind}`, severity: 'warning' });
		return 'failed';
	}

	try {
		let recipient: BillingRecipient | null = null;
		if (opts.orgId) recipient = (await resolveOrgRecipient(opts.orgId)).recipient;
		else if (opts.uid) recipient = await resolveBillingRecipient(opts.uid, opts.customerId);

		if (!recipient) {
			await ref.set({ outcome: 'no_recipient' }, { merge: true });
			await logServerError(new Error(`No email address on file for ${opts.kind} notice`), {
				source: 'webhook', route: `billing-notice:${opts.kind}`, uid: opts.uid ?? null,
				meta: { key: opts.key, orgId: opts.orgId ?? null }, severity: 'warning',
			});
			return 'no_recipient';
		}

		await opts.send(recipient.email, recipient.name);
		await ref.set({ outcome: 'sent', sentAt: FieldValue.serverTimestamp() }, { merge: true });
		return 'sent';
	} catch (e) {
		await logServerError(e, {
			source: 'webhook', route: `billing-notice:${opts.kind}`, uid: opts.uid ?? null,
			meta: { key: opts.key }, severity: 'error',
		});
		// A permanent rejection (bad address etc. — Resend 4xx other than 429)
		// will never succeed on retry: keep the claim so we stop trying.
		const m = /Resend error (\d{3})/.exec(e instanceof Error ? e.message : '');
		if (m && m[1].startsWith('4') && m[1] !== '429') {
			await ref.set({ outcome: 'rejected' }, { merge: true });
			return 'rejected';
		}
		// Transient: release the claim and report 'failed' so the webhook
		// returns 500 and Stripe redelivers. Everything it does is idempotent.
		await ref.delete().catch(() => {});
		return 'failed';
	}
}

/** Human plan name for a subscription's first item. */
export function planNameFor(sub: Stripe.Subscription, fallback = 'OmniPlot'): string {
	const price = sub.items.data[0]?.price;
	const cfg = price?.metadata?.tier ?? price?.metadata?.plan ?? '';
	const nick = price?.nickname ?? '';
	if (nick) return nick;
	if (cfg) return cfg.charAt(0).toUpperCase() + cfg.slice(1);
	return fallback;
}

/** "Visa •••• 4242" from a subscription/customer default payment method, best-effort. */
export async function cardLabelFor(sub: Stripe.Subscription): Promise<string | null> {
	try {
		const pmRef = sub.default_payment_method;
		let pm: Stripe.PaymentMethod | null = null;
		if (pmRef) pm = typeof pmRef === 'string' ? await stripe.paymentMethods.retrieve(pmRef, {}, connectedAccount) : pmRef;
		else {
			const customerId = typeof sub.customer === 'string' ? sub.customer : sub.customer.id;
			const c = await stripe.customers.retrieve(customerId, { expand: ['invoice_settings.default_payment_method'] }, connectedAccount);
			const dpm = !('deleted' in c) ? c.invoice_settings?.default_payment_method : null;
			if (dpm && typeof dpm !== 'string') pm = dpm;
		}
		if (pm?.card) return `${pm.card.brand.charAt(0).toUpperCase()}${pm.card.brand.slice(1)} •••• ${pm.card.last4}`;
	} catch { /* optional detail */ }
	return null;
}
