import { beforeEach, describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import { createFakeDb, jsonRequest, type FakeDb } from '../../../../test/firestore-fake';

let db: FakeDb;
const stripe = vi.hoisted(() => ({ subscriptions: { list: vi.fn(), update: vi.fn() } }));
const verifyIdToken = vi.hoisted(() => vi.fn());
const tierFromSubscription = vi.hoisted(() => vi.fn());
vi.mock('firebase-admin/firestore', async () => (await import('../../../../test/firestore-fake')).firestoreModule);
vi.mock('$lib/server/stripe', () => ({ stripe, connectedAccount: { stripeAccount: 'acct_t' } }));
vi.mock('$lib/server/firebase-admin', async () => (await import('../../../../test/firestore-fake')).adminModule(() => db, { verifyIdToken }));
vi.mock('$lib/server/stripe-ledger', () => ({ tierFromSubscription }));

import { POST, DELETE } from './+server';

const run = (h: typeof POST) => h({ request: jsonRequest('POST') } as never);

beforeEach(() => {
	db = createFakeDb({ 'users/u1': { tier: 'pro', subscription: { stripeSubscriptionId: 'sub_1' } } });
	stripe.subscriptions.list.mockReset();
	stripe.subscriptions.update.mockReset().mockResolvedValue({ id: 'sub_1' });
	verifyIdToken.mockReset().mockResolvedValue('u1');
	tierFromSubscription.mockReset().mockResolvedValue('pro');
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('POST /api/billing/pause', () => {
	it('requires sign-in and a subscription', async () => {
		verifyIdToken.mockResolvedValue(null);
		expect((await run(POST)).status).toBe(401);
		verifyIdToken.mockResolvedValue('u1');
		db = createFakeDb({ 'users/u1': {} });
		expect((await run(POST)).status).toBe(404);
	});
	it('voids billing and drops the user to free', async () => {
		expect((await run(POST)).status).toBe(200);
		expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', { pause_collection: { behavior: 'void' } }, { stripeAccount: 'acct_t' });
		expect(db.read('users/u1')).toMatchObject({ tier: 'free', subscription: { pausedCollection: true, stripeSubscriptionId: 'sub_1' } });
	});
	it('never demotes an admin account', async () => {
		db = createFakeDb({ 'users/u1': { tier: 'admin', subscription: { stripeSubscriptionId: 'sub_1' } } });
		await run(POST);
		expect(db.read('users/u1')!.tier).toBe('admin');
		expect(db.read('users/u1')!.subscription.pausedCollection).toBe(true);
	});
	it('finds the subscription by customer when none is stored', async () => {
		db = createFakeDb({ 'users/u1': { subscription: { stripeCustomerId: 'cus_1' } } });
		stripe.subscriptions.list.mockResolvedValue({ data: [{ id: 'sub_found' }] });
		await run(POST);
		expect(stripe.subscriptions.update.mock.calls[0][0]).toBe('sub_found');
	});
	it('maps Stripe errors and unexpected errors', async () => {
		stripe.subscriptions.update.mockRejectedValue(new Stripe.errors.StripeError({ message: 'nope', type: 'api_error', statusCode: 400 } as never));
		expect((await run(POST)).status).toBe(400);
		stripe.subscriptions.update.mockRejectedValue(new Error('x'));
		const res = await run(POST);
		expect(res.status).toBe(500);
		expect((await res.json()).error).toBe('Could not pause subscription.');
	});
});

describe('DELETE /api/billing/pause', () => {
	it('clears the pause and restores the paid tier', async () => {
		db = createFakeDb({ 'users/u1': { tier: 'free', subscription: { stripeSubscriptionId: 'sub_1', pausedCollection: true } } });
		expect((await run(DELETE)).status).toBe(200);
		expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', { pause_collection: null }, { stripeAccount: 'acct_t' });
		expect(db.read('users/u1')).toMatchObject({ tier: 'pro', subscription: { pausedCollection: false } });
	});
	it('leaves the tier alone when it cannot be resolved', async () => {
		tierFromSubscription.mockResolvedValue(null);
		db = createFakeDb({ 'users/u1': { tier: 'free', subscription: { stripeSubscriptionId: 'sub_1' } } });
		await run(DELETE);
		expect(db.read('users/u1')!.tier).toBe('free');
	});
	it('requires sign-in and a subscription, and reports failures', async () => {
		verifyIdToken.mockResolvedValue(null);
		expect((await run(DELETE)).status).toBe(401);
		verifyIdToken.mockResolvedValue('u1');
		db = createFakeDb({ 'users/u1': {} });
		expect((await run(DELETE)).status).toBe(404);
		db = createFakeDb({ 'users/u1': { subscription: { stripeSubscriptionId: 's' } } });
		stripe.subscriptions.update.mockRejectedValue(new Error('x'));
		expect((await (await run(DELETE)).json()).error).toBe('Could not resume subscription.');
	});
});
