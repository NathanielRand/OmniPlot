import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import Stripe from 'stripe';
import { stripe, connectedAccount } from '$lib/server/stripe';
import { getAdminDb, verifyIdToken } from '$lib/server/firebase-admin';
import { getOrgRole, roleAtLeast } from '$lib/server/org-auth';
import { FieldValue } from 'firebase-admin/firestore';

// Cancellation emails (scheduled / undone / ended) are NOT sent from here.
// They're sent by the Stripe webhook off the actual subscription transition,
// so a cancel started in the Billing Portal or by an admin gets the same
// email as one started in the app — and nothing is emailed twice.

interface Target {
	kind: 'user' | 'org';
	uid: string;
	orgId: string | null;
	subId: string;
}

class HttpError extends Error {
	constructor(public status: number, message: string) { super(message); }
}

async function readBody(request: Request): Promise<{ type?: string; orgId?: string }> {
	try { return await request.json(); } catch { return {}; }
}

/**
 * Resolves WHICH subscription this request acts on, and checks the caller may.
 * Individual: the user's own sub. Team: the org's sub, owner only (same bar as
 * the Billing Portal route).
 */
async function resolveTarget(request: Request): Promise<Target> {
	const uid = await verifyIdToken(request.headers.get('authorization'));
	if (!uid) throw new HttpError(401, 'Unauthorized');

	const { type, orgId } = await readBody(request);
	const db = getAdminDb();

	if (type === 'org' && orgId) {
		const role = await getOrgRole(orgId, uid);
		if (!role || !roleAtLeast(role, 'owner')) throw new HttpError(403, 'Only the team owner can change the team subscription.');
		const org = (await db.doc(`orgs/${orgId}`).get()).data() ?? {};
		let subId: string = org.stripeSubscriptionId ?? '';
		if (!subId && org.stripeCustomerId) {
			subId = await findLiveSub(org.stripeCustomerId, (s) => s.metadata?.orgId === orgId) ?? '';
		}
		if (!subId) throw new HttpError(404, 'No active team subscription found.');
		return { kind: 'org', uid, orgId, subId };
	}

	const data = (await db.doc(`users/${uid}`).get()).data() ?? {};
	let subId: string = data.subscription?.stripeSubscriptionId ?? '';
	if (!subId) {
		// Handles users who subscribed before stripeSubscriptionId was stored.
		// The customer can also hold a team subscription, so only accept one
		// that belongs to this user and isn't an org's.
		const customerId: string = data.subscription?.stripeCustomerId ?? '';
		if (customerId) subId = await findLiveSub(customerId, (s) => s.metadata?.type !== 'org' && (!s.metadata?.uid || s.metadata.uid === uid)) ?? '';
	}
	if (!subId) throw new HttpError(404, 'No active subscription found.');
	return { kind: 'user', uid, orgId: null, subId };
}

async function findLiveSub(customerId: string, belongs: (s: Stripe.Subscription) => boolean): Promise<string | null> {
	const list = await stripe.subscriptions.list({ customer: customerId, limit: 20 }, connectedAccount);
	return list.data.find(belongs)?.id ?? null;
}

function fail(err: unknown, label: string, fallback: string) {
	if (err instanceof HttpError) return json({ error: err.message }, { status: err.status });
	if (err instanceof Stripe.errors.StripeError) {
		return json({ error: err.message }, { status: err.statusCode ?? 500 });
	}
	console.error(`[${label}]`, err);
	return json({ error: fallback }, { status: 500 });
}

// POST — cancel at period end
export const POST: RequestHandler = async ({ request }) => {
	try {
		const t = await resolveTarget(request);
		await stripe.subscriptions.update(t.subId, { cancel_at_period_end: true }, connectedAccount);

		// Write through so the UI updates before the webhook lands.
		const db = getAdminDb();
		if (t.kind === 'org') {
			await db.doc(`orgs/${t.orgId}`).set({ cancelAtPeriodEnd: true, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
		} else {
			await db.doc(`users/${t.uid}`).set({ subscription: { cancelAtPeriodEnd: true }, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
		}
		return json({ ok: true });
	} catch (err) {
		return fail(err, 'cancel', 'Could not cancel subscription.');
	}
};

// PUT — cancel immediately, no proration/refund for the remainder of the
// current period. Self-service equivalent of the admin `cancel_now` action.
export const PUT: RequestHandler = async ({ request }) => {
	try {
		const t = await resolveTarget(request);
		await stripe.subscriptions.cancel(t.subId, {}, connectedAccount);

		// The webhook's customer.subscription.deleted handler also reconciles
		// this; writing through here just makes the UI immediate.
		const db = getAdminDb();
		if (t.kind === 'org') {
			await db.doc(`orgs/${t.orgId}`).set({
				subscriptionStatus: 'canceled', cancelAtPeriodEnd: false, currentPeriodEnd: null,
				updatedAt: FieldValue.serverTimestamp(),
			}, { merge: true });
		} else {
			const ref = db.doc(`users/${t.uid}`);
			// Never demote an admin via billing state (the webhook sync agrees).
			const isAdmin = (await ref.get()).data()?.tier === 'admin';
			await ref.set({
				...(isAdmin ? {} : { tier: 'free' }),
				subscription: { status: 'canceled', cancelAtPeriodEnd: false, currentPeriodEnd: null },
				updatedAt: FieldValue.serverTimestamp(),
			}, { merge: true });
		}
		return json({ ok: true });
	} catch (err) {
		return fail(err, 'cancel-now', 'Could not cancel subscription.');
	}
};

// DELETE — reactivate (undo a scheduled cancellation)
export const DELETE: RequestHandler = async ({ request }) => {
	try {
		const t = await resolveTarget(request);

		// A cancellation scheduled in the Billing Portal may be a fixed
		// `cancel_at` rather than `cancel_at_period_end`; clear whichever is set
		// or "Undo" would silently do nothing.
		const current = await stripe.subscriptions.retrieve(t.subId, {}, connectedAccount);
		if (current.status === 'canceled') throw new HttpError(409, 'This subscription has already ended. Start a new plan instead.');
		// Send exactly ONE of the two: Stripe also reports `cancel_at` when
		// `cancel_at_period_end` is true, and rejects an update that sets both.
		await stripe.subscriptions.update(
			t.subId,
			current.cancel_at_period_end ? { cancel_at_period_end: false } : { cancel_at: '' },
			connectedAccount,
		);

		const db = getAdminDb();
		if (t.kind === 'org') {
			await db.doc(`orgs/${t.orgId}`).set({ cancelAtPeriodEnd: false, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
		} else {
			await db.doc(`users/${t.uid}`).set({ subscription: { cancelAtPeriodEnd: false }, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
		}
		return json({ ok: true });
	} catch (err) {
		return fail(err, 'reactivate', 'Could not reactivate subscription.');
	}
};
