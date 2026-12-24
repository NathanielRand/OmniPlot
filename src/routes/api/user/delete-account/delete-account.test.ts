import { beforeEach, describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import { createFakeDb, jsonRequest, type FakeDb } from '../../../../test/firestore-fake';

let db: FakeDb;
const stripe = vi.hoisted(() => ({ subscriptions: { list: vi.fn(), cancel: vi.fn() } }));
const verifyIdToken = vi.hoisted(() => vi.fn());
const deleteUser = vi.hoisted(() => vi.fn());
vi.mock('$lib/server/stripe', () => ({ stripe, connectedAccount: { stripeAccount: 'acct_t' } }));
vi.mock('$lib/server/firebase-admin', async () => (await import('../../../../test/firestore-fake')).adminModule(() => db, { verifyIdToken, getAdminAuth: () => ({ deleteUser }) }));

import { POST } from './+server';

const run = () => POST({ request: jsonRequest('POST') } as never);
const stripeErr = (status: number, message: string, code?: string) => Object.assign(new Stripe.errors.StripeError({ message, type: 'api_error', statusCode: status } as never), { code });

beforeEach(() => {
	db = createFakeDb({
		'users/u1': { email: 'a@x.com', subscription: { stripeCustomerId: 'cus_1' } },
		'users/u1/sessions/s1': { ua: 'x' },
		'jobs/j1': { userId: 'u1' }, 'jobs/j2': { userId: 'other' },
		'userPatterns/p1': { ownerId: 'u1' }, 'plotters/pl1': { userId: 'u1' },
		'transactions/t1': { uid: 'u1', amount: 2900 },
	});
	stripe.subscriptions.list.mockReset().mockResolvedValue({ data: [{ id: 'sub_1' }] });
	stripe.subscriptions.cancel.mockReset().mockResolvedValue({});
	verifyIdToken.mockReset().mockResolvedValue('u1');
	deleteUser.mockReset().mockResolvedValue(undefined);
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('POST /api/user/delete-account', () => {
	it('requires sign-in', async () => {
		verifyIdToken.mockResolvedValue(null);
		expect((await run()).status).toBe(401);
		expect(db.read('users/u1')).toBeDefined();
	});

	it('cancels billing first, deletes owned data, keeps the revenue ledger, and deletes the auth user last', async () => {
		const res = await run();
		expect(res.status).toBe(200);
		expect(stripe.subscriptions.cancel).toHaveBeenCalledWith('sub_1', {}, { stripeAccount: 'acct_t' });
		expect(db.read('users/u1')).toBeUndefined();
		expect(db.read('users/u1/sessions/s1')).toBeUndefined();
		expect(db.read('jobs/j1')).toBeUndefined();
		expect(db.read('jobs/j2')).toBeDefined();
		expect(db.read('userPatterns/p1')).toBeUndefined();
		expect(db.read('plotters/pl1')).toBeUndefined();
		expect(db.read('transactions/t1')).toBeDefined();
		expect(deleteUser).toHaveBeenCalledWith('u1');
	});

	it('aborts with the account intact when Stripe cannot cancel (so billing never continues unseen)', async () => {
		stripe.subscriptions.cancel.mockRejectedValue(stripeErr(500, 'Stripe is down'));
		const res = await run();
		expect(res.status).toBe(500);
		expect(db.read('users/u1')).toBeDefined();
		expect(db.read('jobs/j1')).toBeDefined();
		expect(deleteUser).not.toHaveBeenCalled();
	});

	it('tolerates a subscription that is already gone', async () => {
		stripe.subscriptions.cancel.mockRejectedValue(stripeErr(404, 'No such subscription', 'resource_missing'));
		expect((await run()).status).toBe(200);
		expect(deleteUser).toHaveBeenCalled();
	});

	it('cancels every live subscription on the customer', async () => {
		stripe.subscriptions.list.mockResolvedValue({ data: [{ id: 'sub_a' }, { id: 'sub_b' }] });
		await run();
		expect(stripe.subscriptions.cancel).toHaveBeenCalledTimes(2);
	});

	it('works for a user with no billing at all', async () => {
		db = createFakeDb({ 'users/u1': { email: 'a@x.com' } });
		expect((await run()).status).toBe(200);
		expect(stripe.subscriptions.list).not.toHaveBeenCalled();
	});

	it('also cancels team subscriptions on owned orgs that have no other members', async () => {
		db.store.set('orgs/o1', { ownerId: 'u1', stripeCustomerId: 'cus_org' });
		db.store.set('orgs/o1/members/u1', { role: 'owner' });
		await run();
		expect(stripe.subscriptions.list).toHaveBeenCalledWith({ customer: 'cus_org', limit: 20 }, expect.anything());
	});

	it('refuses (409) before touching billing when an owned team has other members', async () => {
		db.store.set('orgs/o1', { ownerId: 'u1', stripeCustomerId: 'cus_org' });
		db.store.set('orgs/o1/members/u1', { role: 'owner' });
		db.store.set('orgs/o1/members/m2', { role: 'tech' });
		const res = await run();
		expect(res.status).toBe(409);
		expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
		expect(db.read('users/u1')).toBeDefined();
	});

	describe('shops', () => {
		const shopOwner = () => {
			db.store.set('users/u1', { email: 'a@x.com', shopId: 's1', shopRole: 'owner', subscription: { stripeCustomerId: 'cus_1' } });
			db.store.set('shops/s1', { stripeCustomerId: 'cus_shop' });
			db.store.set('shops/s1/members/u1', { role: 'owner' });
			db.store.set('shopInvites/i1', { shopId: 's1' });
			db.store.set('shopInvites/i2', { shopId: 'other' });
		};
		it('refuses (409) when the shop has other members, before any billing change', async () => {
			shopOwner();
			db.store.set('shops/s1/members/m2', { role: 'tech' });
			expect((await run()).status).toBe(409);
			expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
			expect(db.read('shops/s1')).toBeDefined();
		});
		it('removes a sole-member shop, its invites, and cancels the shop customer too', async () => {
			shopOwner();
			expect((await run()).status).toBe(200);
			expect(db.read('shops/s1')).toBeUndefined();
			expect(db.read('shops/s1/members/u1')).toBeUndefined();
			expect(db.read('shopInvites/i1')).toBeUndefined();
			expect(db.read('shopInvites/i2')).toBeDefined();
			const customers = stripe.subscriptions.list.mock.calls.map((c) => c[0].customer).sort();
			expect(customers).toEqual(['cus_1', 'cus_shop']);
		});
		it('lets a non-owner member simply leave', async () => {
			db.store.set('users/u1', { shopId: 's1', shopRole: 'tech' });
			db.store.set('shops/s1/members/u1', { role: 'tech' });
			db.store.set('shops/s1', { name: 'S' });
			expect((await run()).status).toBe(200);
			expect(db.read('shops/s1/members/u1')).toBeUndefined();
			expect(db.read('shops/s1')).toBeDefined();
		});
	});

	it('returns 500 and keeps going safe when auth deletion fails', async () => {
		deleteUser.mockRejectedValue(new Error('auth down'));
		expect((await run()).status).toBe(500);
	});
});
