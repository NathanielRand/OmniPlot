import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeDb, jsonRequest, type FakeDb } from '../../../../test/firestore-fake';

let db: FakeDb;
const verifyIdToken = vi.hoisted(() => vi.fn());
vi.mock('firebase-admin/firestore', async () => (await import('../../../../test/firestore-fake')).firestoreModule);
vi.mock('$lib/server/firebase-admin', async () => (await import('../../../../test/firestore-fake')).adminModule(() => db, { verifyIdToken }));

import { PUT } from './+server';

beforeEach(() => { db = createFakeDb({ 'users/u1': { email: 'a@x.com' } }); verifyIdToken.mockReset().mockResolvedValue('u1'); });
const put = (body: unknown) => PUT({ request: jsonRequest('PUT', body) } as never);

describe('PUT /api/user/notification-prefs', () => {
	it('requires sign-in', async () => {
		verifyIdToken.mockResolvedValue(null);
		expect((await put({ prefs: {} })).status).toBe(401);
	});
	it('saves the optional preferences', async () => {
		const res = await put({ prefs: { jobComplete: false, newsletter: true } });
		expect(res.status).toBe(200);
		const { prefs } = await res.json();
		expect(prefs).toMatchObject({ jobComplete: false, newsletter: true });
		expect(db.read('users/u1')!.notificationPrefs).toEqual(prefs);
		expect(db.read('users/u1')!.email).toBe('a@x.com');
	});
	it('drops financial keys — they can never be switched off', async () => {
		const { prefs } = await (await put({ prefs: { receipt: false, upcoming_renewal: false, payment_failed: false, refund: false, cancel_scheduled: false, jobComplete: true } })).json();
		for (const k of ['receipt', 'upcoming_renewal', 'payment_failed', 'refund', 'cancel_scheduled']) expect(prefs).not.toHaveProperty(k);
		expect(Object.keys(db.read('users/u1')!.notificationPrefs).sort()).toEqual(['changelog', 'jobComplete', 'jobFailed', 'newsletter', 'usageWarning']);
	});
	it('accepts the bare prefs object and tolerates a malformed body', async () => {
		expect((await (await put({ jobFailed: false })).json()).prefs.jobFailed).toBe(false);
		const bad = await PUT({ request: new Request('http://x', { method: 'PUT', headers: { authorization: 'Bearer t' }, body: '{' }) } as never);
		expect(bad.status).toBe(200);
	});
});
