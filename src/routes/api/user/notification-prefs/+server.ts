import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { FieldValue } from 'firebase-admin/firestore';
import { getAdminDb, verifyIdToken } from '$lib/server/firebase-admin';
import { sanitizeNotificationPrefs } from '$lib/billing-notices';

// PUT — save optional notification preferences. Only the whitelisted optional
// keys are stored; financial notices (receipts, upcoming charges, failed
// payments, cancellations, refunds) can't be configured and any such key sent
// here is dropped.
export const PUT: RequestHandler = async ({ request }) => {
	const uid = await verifyIdToken(request.headers.get('authorization'));
	if (!uid) return json({ error: 'Unauthorized' }, { status: 401 });

	const body = await request.json().catch(() => null);
	const prefs = sanitizeNotificationPrefs(body?.prefs ?? body);

	await getAdminDb().doc(`users/${uid}`).set(
		{ notificationPrefs: prefs, updatedAt: FieldValue.serverTimestamp() },
		{ merge: true },
	);
	return json({ ok: true, prefs });
};
