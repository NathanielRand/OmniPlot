import { beforeEach, describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import { createFakeDb, jsonRequest, type FakeDb } from '../../../../../test/firestore-fake';

let db: FakeDb;
const stripe = vi.hoisted(() => ({ subscriptions: { list: vi.fn(), update: vi.fn(), cancel: vi.fn(), retrieve: vi.fn() } }));
const verifyIdToken = vi.hoisted(() => vi.fn());
const tierFromSubscription = vi.hoisted(() => vi.fn());
vi.mock('firebase-admin/firestore', async () => (await import('../../../../../test/firestore-fake')).firestoreModule);
vi.mock('$lib/server/stripe', () => ({ stripe, connectedAccount: { stripeAccount: 'acct_t' } }));
vi.mock('$lib/server/firebase-admin', async () => (await import('../../../../../test/firestore-fake')).adminModule(() => db, { verifyIdToken }));
vi.mock('$lib/server/stripe-ledger', () => ({ tierFromSubscription }));

import { POST } from './+server';

const act = (body: unknown) => POST({ request: jsonRequest('POST', body) } as never);
const live = (over: Record<string, unknown> = {}) => ({ status: 'active', cancel_at_period_end: false, cancel_at: null, ...over });

beforeEach(() => {
	db = createFakeDb({
		'users/admin': { tier: 'admin' },
		'users/t1': { tier: 'pro', subscription: { stripeSubscriptionId: 'sub_1', status: 'active' } },
	});
	Object.values(stripe.subscriptions).forEach((f) => f.mockReset().mockResolvedValue({ id: 'sub_1' }));
	verifyIdToken.mockReset().mockResolvedValue('admin');
	tierFromSubscription.mockReset().mockResolvedValue('pro');
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('authorisation and input', () => {
	it('403s for non-admins and signed-out callers, without touching Stripe', async () => {
		verifyIdToken.mockResolvedValue('t1');
		expect((await act({ uid: 't1', action: 'cancel_now' })).status).toBe(403);
		verifyIdToken.mockResolvedValue(null);
		expect((await act({ uid: 't1', action: 'cancel_now' })).status).toBe(403);
		expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
	});
	it('400s without uid/action and for an unknown action', async () => {
		expect((await act({ uid: 't1' })).status).toBe(400);
		expect((await act({ uid: 't1', action: 'explode' })).status).toBe(400);
	});
	it('404s when the user has no Stripe subscription', async () => {
		db.store.set('users/t2', {});
		expect((await act({ uid: 't2', action: 'resume' })).status).toBe(404);
	});
	it('resolves a subscription from the customer when none is stored', async () => {
		db.store.set('users/t2', { subscription: { stripeCustomerId: 'cus_2' } });
		stripe.subscriptions.list.mockResolvedValue({ data: [{ id: 'sub_found' }] });
		await act({ uid: 't2', action: 'cancel_at_period_end' });
		expect(stripe.subscriptions.update.mock.calls[0][0]).toBe('sub_found');
	});
});

describe('actions', () => {
	it('cancel_at_period_end schedules the cancel and records it (email comes from the webhook)', async () => {
		const res = await act({ uid: 't1', action: 'cancel_at_period_end' });
		expect(await res.json()).toEqual({ ok: true, subscriptionId: 'sub_1' });
		expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', { cancel_at_period_end: true }, { stripeAccount: 'acct_t' });
		expect(db.read('users/t1')!.subscription.cancelAtPeriodEnd).toBe(true);
	});

	it('cancel_now ends the subscription and drops the user to free', async () => {
		await act({ uid: 't1', action: 'cancel_now' });
		expect(stripe.subscriptions.cancel).toHaveBeenCalledWith('sub_1', {}, { stripeAccount: 'acct_t' });
		expect(db.read('users/t1')).toMatchObject({ tier: 'free', subscription: { status: 'canceled', cancelAtPeriodEnd: false, currentPeriodEnd: null } });
	});
	it('cancel_now never demotes an admin target', async () => {
		db.store.set('users/t1', { tier: 'admin', subscription: { stripeSubscriptionId: 'sub_1' } });
		await act({ uid: 't1', action: 'cancel_now' });
		expect(db.read('users/t1')!.tier).toBe('admin');
	});

	describe('resume', () => {
		it('clears cancel_at_period_end alone', async () => {
			stripe.subscriptions.retrieve.mockResolvedValue(live({ cancel_at_period_end: true, cancel_at: 1800000000 }));
			expect((await act({ uid: 't1', action: 'resume' })).status).toBe(200);
			expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', { cancel_at_period_end: false }, { stripeAccount: 'acct_t' });
			expect(db.read('users/t1')!.subscription.cancelAtPeriodEnd).toBe(false);
		});
		it('clears a portal-set cancel_at alone, otherwise resume would silently do nothing', async () => {
			stripe.subscriptions.retrieve.mockResolvedValue(live({ cancel_at: 1800000000 }));
			await act({ uid: 't1', action: 'resume' });
			expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', { cancel_at: '' }, { stripeAccount: 'acct_t' });
		});
		it.each(['canceled', 'incomplete_expired'])('refuses a %s subscription with a 409', async (status) => {
			stripe.subscriptions.retrieve.mockResolvedValue(live({ status }));
			const res = await act({ uid: 't1', action: 'resume' });
			expect(res.status).toBe(409);
			expect((await res.json()).error).toMatch(/already ended/);
			expect(stripe.subscriptions.update).not.toHaveBeenCalled();
		});
	});

	describe('pause / unpause', () => {
		it('pause voids billing and drops to free, except for admins', async () => {
			await act({ uid: 't1', action: 'pause' });
			expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', { pause_collection: { behavior: 'void' } }, expect.anything());
			expect(db.read('users/t1')).toMatchObject({ tier: 'free', subscription: { pausedCollection: true } });
			db.store.set('users/t1', { tier: 'admin', subscription: { stripeSubscriptionId: 'sub_1' } });
			await act({ uid: 't1', action: 'pause' });
			expect(db.read('users/t1')!.tier).toBe('admin');
		});
		it('unpause restores the resolved tier', async () => {
			db.store.set('users/t1', { tier: 'free', subscription: { stripeSubscriptionId: 'sub_1', pausedCollection: true } });
			await act({ uid: 't1', action: 'unpause' });
			expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', { pause_collection: null }, expect.anything());
			expect(db.read('users/t1')).toMatchObject({ tier: 'pro', subscription: { pausedCollection: false } });
		});
		it('unpause leaves the tier when it cannot be resolved', async () => {
			tierFromSubscription.mockResolvedValue(null);
			db.store.set('users/t1', { tier: 'free', subscription: { stripeSubscriptionId: 'sub_1' } });
			await act({ uid: 't1', action: 'unpause' });
			expect(db.read('users/t1')!.tier).toBe('free');
		});
	});
});

describe('errors', () => {
	it('passes Stripe errors through with their status', async () => {
		stripe.subscriptions.cancel.mockRejectedValue(new Stripe.errors.StripeError({ message: 'no such sub', type: 'invalid_request_error', statusCode: 404 } as never));
		const res = await act({ uid: 't1', action: 'cancel_now' });
		expect(res.status).toBe(404);
		expect(db.read('users/t1')!.tier).toBe('pro');
	});
	it('hides unexpected failures', async () => {
		stripe.subscriptions.cancel.mockRejectedValue(new Error('boom'));
		const res = await act({ uid: 't1', action: 'cancel_now' });
		expect(res.status).toBe(500);
		expect((await res.json()).error).toBe('Unexpected server error.');
	});
});
