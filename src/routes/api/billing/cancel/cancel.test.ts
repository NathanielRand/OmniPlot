import { beforeEach, describe, expect, it, vi } from 'vitest';

const { update, retrieve, docSet } = vi.hoisted(() => ({
	update: vi.fn(async (..._a: unknown[]) => ({})),
	retrieve: vi.fn(),
	docSet: vi.fn(async () => {}),
}));

vi.mock('$lib/server/stripe', () => ({
	stripe: { subscriptions: { update, retrieve, cancel: vi.fn(), list: vi.fn() } },
	connectedAccount: { stripeAccount: 'acct_test' },
}));
vi.mock('$lib/server/firebase-admin', () => ({
	verifyIdToken: async () => 'u1',
	getAdminDb: () => ({
		doc: () => ({ get: async () => ({ data: () => ({ subscription: { stripeSubscriptionId: 'sub_1' }, tier: 'lite' }) }), set: docSet }),
	}),
}));
vi.mock('$lib/server/org-auth', () => ({ getOrgRole: vi.fn(), roleAtLeast: vi.fn() }));
vi.mock('firebase-admin/firestore', () => ({ FieldValue: { serverTimestamp: () => 'TS' } }));

import { DELETE } from './+server';

const call = () => DELETE({ request: new Request('http://x/api/billing/cancel', { method: 'DELETE', headers: { authorization: 'Bearer t' } }) } as never);

beforeEach(() => { update.mockClear(); retrieve.mockReset(); docSet.mockClear(); });

describe('DELETE /api/billing/cancel (undo cancellation)', () => {
	it('clears cancel_at_period_end alone — never both params', async () => {
		retrieve.mockResolvedValue({ status: 'active', cancel_at_period_end: true, cancel_at: 1800000000 });
		const res = await call();
		expect(res.status).toBe(200);
		expect(update).toHaveBeenCalledWith('sub_1', { cancel_at_period_end: false }, expect.anything());
	});

	it('clears a portal-style cancel_at alone', async () => {
		retrieve.mockResolvedValue({ status: 'active', cancel_at_period_end: false, cancel_at: 1800000000 });
		await call();
		expect(update).toHaveBeenCalledWith('sub_1', { cancel_at: '' }, expect.anything());
	});

	it('refuses to "undo" a subscription that already ended', async () => {
		retrieve.mockResolvedValue({ status: 'canceled', cancel_at_period_end: false, cancel_at: null });
		const res = await call();
		expect(res.status).toBe(409);
		expect(update).not.toHaveBeenCalled();
	});
});
