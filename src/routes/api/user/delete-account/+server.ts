import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import Stripe from 'stripe';
import { stripe, connectedAccount } from '$lib/server/stripe';
import { getAdminDb, getAdminAuth, verifyIdToken } from '$lib/server/firebase-admin';

// Deletes every batch of docs matching a query, chunked to Firestore's
// 500-write batch limit.
async function deleteQuery(query: FirebaseFirestore.Query): Promise<void> {
	const snap = await query.get();
	const db = getAdminDb();
	for (let i = 0; i < snap.docs.length; i += 500) {
		const batch = db.batch();
		for (const doc of snap.docs.slice(i, i + 500)) batch.delete(doc.ref);
		await batch.commit();
	}
}

// Cancels every live subscription on a customer. A genuine failure THROWS:
// the caller must abort before deleting anything, otherwise the account is
// gone while Stripe keeps charging the card. Only "already gone" is tolerated.
async function cancelStripeSubscription(customerId: string | undefined | null): Promise<void> {
	if (!customerId) return;
	// No status filter — `subscriptions.list` already excludes fully canceled
	// ones, and a `trialing`/`past_due` sub still needs to be stopped here too
	// or it keeps invoicing a customer whose account no longer exists.
	const subs = await stripe.subscriptions.list({ customer: customerId, limit: 20 }, connectedAccount);
	for (const sub of subs.data) {
		try {
			await stripe.subscriptions.cancel(sub.id, {}, connectedAccount);
		} catch (e) {
			if (e instanceof Stripe.errors.StripeError && e.code === 'resource_missing') continue;
			throw e;
		}
	}
}

// POST /api/user/delete-account — permanently deletes the caller's own
// account: their individual Stripe subscription is canceled immediately,
// their owned Firestore data is removed, and their Firebase Auth user is
// deleted last (so a mid-flow failure leaves them able to sign in and retry).
//
// The `transactions` revenue ledger is never touched here — it's a financial
// record, not user data, and rows already carry the uid as a plain field.
export const POST: RequestHandler = async ({ request }) => {
	const db = getAdminDb();
	try {
		const uid = await verifyIdToken(request.headers.get('authorization'));
		if (!uid) return json({ error: 'Unauthorized' }, { status: 401 });

		const userSnap = await db.doc(`users/${uid}`).get();
		const userData = userSnap.data() ?? {};

		// Validate everything that can refuse the deletion BEFORE touching
		// billing, so a refusal never leaves a cancelled subscription behind.
		// Shop owners must resolve their shop first — there's no ownership
		// transfer mechanism, so we refuse rather than orphan the shop's
		// billing and remaining members. Same for a team (org) with members.
		const isShopOwner = userData.shopRole === 'owner' && !!userData.shopId;
		if (isShopOwner) {
			const members = await db.collection(`shops/${userData.shopId}/members`).get();
			if (members.docs.some((d) => d.id !== uid)) {
				return json({
					error: 'You own a shop with other members. Transfer ownership or remove all other members before deleting your account.',
				}, { status: 409 });
			}
		}
		const ownedOrgs = await db.collection('orgs').where('ownerId', '==', uid).get();
		for (const org of ownedOrgs.docs) {
			const members = await db.collection(`orgs/${org.id}/members`).get();
			if (members.docs.some((m) => m.id !== uid)) {
				return json({
					error: 'You own a team with other members. Transfer ownership or remove all other members before deleting your account.',
				}, { status: 409 });
			}
		}
		const customerIds = new Set<string>();
		const addCustomer = (id: unknown) => { if (typeof id === 'string' && id) customerIds.add(id); };
		addCustomer(userData.subscription?.stripeCustomerId);
		for (const org of ownedOrgs.docs) addCustomer(org.data().stripeCustomerId);
		if (isShopOwner) {
			addCustomer((await db.doc(`shops/${userData.shopId}`).get()).data()?.stripeCustomerId);
		}
		// Billing before anything destructive: if Stripe can't cancel, we abort
		// with the account intact rather than delete it while still charging.
		for (const id of customerIds) await cancelStripeSubscription(id);

		if (isShopOwner) {
			// Sole member — remove the shop, along with any invites still
			// pointing at it. (Billing is cancelled up front, below.)
			await deleteQuery(db.collection('shopInvites').where('shopId', '==', userData.shopId));
			await db.doc(`shops/${userData.shopId}/members/${uid}`).delete();
			await db.doc(`shops/${userData.shopId}`).delete();
		} else if (userData.shopId) {
			// Non-owner member — just leave the shop.
			await db.doc(`shops/${userData.shopId}/members/${uid}`).delete().catch(() => {});
		}

		// Remove owned Firestore data.
		await Promise.all([
			deleteQuery(db.collection('jobs').where('userId', '==', uid)),
			deleteQuery(db.collection('userPatterns').where('ownerId', '==', uid)),
			deleteQuery(db.collection('patternModeration').where('ownerId', '==', uid)),
			deleteQuery(db.collection('patternAdjustments').where('requestedBy', '==', uid)),
			deleteQuery(db.collection('plotters').where('userId', '==', uid)),
			deleteQuery(db.collection(`users/${uid}/sessions`)),
		]);

		await db.doc(`users/${uid}`).delete();

		// Delete the Auth user last so a failure above still leaves them able
		// to sign in and retry. Let a failure here throw — swallowing it would
		// leave a zombie: no Firestore data, but Auth still lets them sign in,
		// which just re-creates a fresh (unpaid, empty) profile on next login.
		await getAdminAuth().deleteUser(uid);

		return json({ ok: true });

	} catch (err) {
		if (err instanceof Stripe.errors.StripeError) {
			return json({ error: err.message }, { status: err.statusCode ?? 500 });
		}
		console.error('[delete-account]', err);
		return json({ error: 'Could not delete account.' }, { status: 500 });
	}
};
