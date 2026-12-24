import { beforeEach, describe, expect, it, vi } from 'vitest';

// In-memory stand-in for the Firestore calls billing-notify makes.
const docs = new Map<string, Record<string, unknown>>();
const calls: string[] = [];
const authUsers = new Map<string, { email?: string }>();

function ref(path: string) {
	return {
		get: async () => ({ exists: docs.has(path), data: () => docs.get(path) }),
		create: async (d: Record<string, unknown>) => {
			if (docs.has(path)) throw Object.assign(new Error('exists'), { code: 6 });
			docs.set(path, d); calls.push(`create ${path}`);
		},
		set: async (d: Record<string, unknown>) => { docs.set(path, { ...(docs.get(path) ?? {}), ...d }); calls.push(`set ${path}`); },
		update: async (d: Record<string, unknown>) => {
			if (!docs.has(path)) throw new Error('NOT_FOUND');
			docs.set(path, { ...docs.get(path), ...d }); calls.push(`update ${path}`);
		},
		delete: async () => { docs.delete(path); calls.push(`delete ${path}`); },
	};
}

vi.mock('$lib/server/firebase-admin', () => ({
	getAdminDb: () => ({ doc: ref }),
	getAdminAuth: () => ({
		getUser: async (uid: string) => { const u = authUsers.get(uid); if (!u) throw new Error('no user'); return u; },
	}),
}));
vi.mock('$lib/server/stripe', () => ({ stripe: { customers: { retrieve: vi.fn() } }, connectedAccount: {} }));
vi.mock('$lib/server/log-error', () => ({ logServerError: vi.fn(async () => {}) }));
vi.mock('firebase-admin/firestore', () => ({ FieldValue: { serverTimestamp: () => 'TS' } }));

import { resolveBillingRecipient, sendFinancialNotice } from './billing-notify';

beforeEach(() => { docs.clear(); calls.length = 0; authUsers.clear(); });

describe('sendFinancialNotice', () => {
	const base = { kind: 'payment_failed' as const, key: 'failed_in_1_1', uid: 'u1' };

	it('sends once, and a redelivery with the same key is a duplicate', async () => {
		docs.set('users/u1', { email: 'a@b.co', displayName: 'Sam' });
		const send = vi.fn(async () => {});
		expect(await sendFinancialNotice({ ...base, send })).toBe('sent');
		expect(await sendFinancialNotice({ ...base, send })).toBe('duplicate');
		expect(send).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledWith('a@b.co', 'Sam');
	});

	it('a transient failure releases the claim so the webhook retry can send', async () => {
		docs.set('users/u1', { email: 'a@b.co' });
		expect(await sendFinancialNotice({ ...base, send: async () => { throw new Error('network down'); } })).toBe('failed');
		expect(docs.has('billingNotices/failed_in_1_1')).toBe(false);
		const send = vi.fn(async () => {});
		expect(await sendFinancialNotice({ ...base, send })).toBe('sent');
	});

	it('a permanent Resend 4xx keeps the claim and does not ask for a retry', async () => {
		docs.set('users/u1', { email: 'bad@b.co' });
		const r = await sendFinancialNotice({ ...base, send: async () => { throw new Error('[email] Resend error 422: invalid'); } });
		expect(r).toBe('rejected');
		expect(docs.get('billingNotices/failed_in_1_1')).toMatchObject({ outcome: 'rejected' });
	});

	it('429 is treated as transient', async () => {
		docs.set('users/u1', { email: 'a@b.co' });
		const r = await sendFinancialNotice({ ...base, send: async () => { throw new Error('[email] Resend error 429: slow down'); } });
		expect(r).toBe('failed');
	});

	it('reports no_recipient (never sends) when no address exists anywhere', async () => {
		docs.set('users/u1', { displayName: 'Phone User' });
		const send = vi.fn(async () => {});
		expect(await sendFinancialNotice({ ...base, send })).toBe('no_recipient');
		expect(send).not.toHaveBeenCalled();
	});

	it('ignores any notification preference — financial notices always send', async () => {
		docs.set('users/u1', { email: 'a@b.co', notificationPrefs: { jobComplete: false, newsletter: false, payment_failed: false } });
		const send = vi.fn(async () => {});
		expect(await sendFinancialNotice({ ...base, send })).toBe('sent');
	});
});

describe('resolveBillingRecipient', () => {
	it('prefers the billing email, then login email', async () => {
		docs.set('users/u1', { billingEmail: 'bill@b.co', email: 'login@b.co' });
		expect((await resolveBillingRecipient('u1'))?.email).toBe('bill@b.co');
		docs.set('users/u2', { email: 'login@b.co' });
		expect((await resolveBillingRecipient('u2'))?.email).toBe('login@b.co');
	});

	it('finds a phone-signin user’s address in Firebase Auth and writes it back', async () => {
		docs.set('users/u3', { displayName: 'P' });
		authUsers.set('u3', { email: 'auth@b.co' });
		expect((await resolveBillingRecipient('u3'))?.email).toBe('auth@b.co');
		expect(docs.get('users/u3')).toMatchObject({ email: 'auth@b.co' });
	});

	it('never re-creates a deleted account profile as a ghost doc', async () => {
		// users/gone has no doc, but Auth still knows an address.
		authUsers.set('gone', { email: 'auth@b.co' });
		await resolveBillingRecipient('gone');
		expect(docs.has('users/gone')).toBe(false);
		expect(calls.some((c) => c === 'set users/gone')).toBe(false);
	});
});
