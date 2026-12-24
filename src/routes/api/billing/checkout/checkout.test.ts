import { beforeEach, describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import { createFakeDb, jsonRequest, type FakeDb } from '../../../../test/firestore-fake';

let db: FakeDb;
const stripe = vi.hoisted(() => ({
	prices: { list: vi.fn() }, customers: { retrieve: vi.fn() },
	subscriptions: { retrieve: vi.fn(), update: vi.fn(), list: vi.fn() }, checkout: { sessions: { create: vi.fn() } },
}));
const verifyIdToken = vi.hoisted(() => vi.fn());
const getConnectedCustomerId = vi.hoisted(() => vi.fn());
const checkRateLimit = vi.hoisted(() => vi.fn());
const syncSubscriptionToFirestore = vi.hoisted(() => vi.fn());
const logServerError = vi.hoisted(() => vi.fn());

vi.mock('$lib/server/stripe', () => ({ stripe, connectedAccount: { stripeAccount: 'acct_t' } }));
vi.mock('$lib/server/firebase-admin', async () => (await import('../../../../test/firestore-fake')).adminModule(() => db, { verifyIdToken }));
vi.mock('$lib/server/stripe-customer', () => ({ getConnectedCustomerId }));
vi.mock('$lib/server/rate-limit', async (orig) => ({ ...(await orig<typeof import('$lib/server/rate-limit')>()), checkRateLimit }));
vi.mock('$lib/server/log-error', () => ({ logServerError }));
vi.mock('$lib/server/stripe-ledger', () => ({ PAID_TIERS: ['lite', 'pro'], syncSubscriptionToFirestore }));

import { POST } from './+server';

const url = 'https://omniplot.app/api/billing/checkout';
const go = (body: unknown) => POST({ request: jsonRequest('POST', body, {}, url), url: new URL(url) } as never);
const liveSub = (over: Record<string, unknown> = {}) => ({
	id: 'sub_1', status: 'active', metadata: { uid: 'u1' }, cancel_at_period_end: false, cancel_at: null, pause_collection: null,
	items: { data: [{ id: 'si_1', price: { id: 'price_lite' } }] }, ...over,
});

beforeEach(() => {
	db = createFakeDb({
		'settings/platform': { plans: { lite: { stripePriceId: 'price_lite', stripeYearlyPriceId: 'price_lite_y' }, pro: { stripePriceId: 'price_pro' } }, shopPlans: { team: { stripePriceId: 'price_team' } } },
		'users/u1': { email: 'a@x.com' },
		'orgs/o1': { ownerId: 'u1' }, 'orgs/o1/members/u1': { role: 'owner' }, 'orgs/o1/members/m1': { role: 'manager' },
	});
	verifyIdToken.mockReset().mockResolvedValue('u1');
	getConnectedCustomerId.mockReset().mockResolvedValue('cus_1');
	checkRateLimit.mockReset().mockResolvedValue({ allowed: true, remaining: 9, retryAfterSeconds: 0 });
	syncSubscriptionToFirestore.mockReset(); logServerError.mockReset();
	stripe.prices.list.mockReset().mockResolvedValue({ data: [] });
	stripe.customers.retrieve.mockReset().mockResolvedValue({ id: 'cus_org' });
	stripe.subscriptions.retrieve.mockReset().mockResolvedValue(null);
	stripe.subscriptions.update.mockReset().mockResolvedValue({ id: 'sub_1' });
	stripe.subscriptions.list.mockReset().mockResolvedValue({ data: [] });
	stripe.checkout.sessions.create.mockReset().mockResolvedValue({ url: 'https://checkout.stripe.test/s' });
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('guards and validation', () => {
	it('requires sign-in and applies the rate limit', async () => {
		verifyIdToken.mockResolvedValue(null);
		expect((await go({ tier: 'lite' })).status).toBe(401);
		verifyIdToken.mockResolvedValue('u1');
		checkRateLimit.mockResolvedValue({ allowed: false, remaining: 0, retryAfterSeconds: 9 });
		expect((await go({ tier: 'lite' })).status).toBe(429);
	});
	it.each([
		['an unknown tier', { tier: 'enterprise' }],
		['a missing tier', {}],
		['a bad interval', { tier: 'lite', interval: 'week' }],
		['a team checkout without an org', { type: 'org', plan: 'team' }],
		['a team checkout with an unknown plan', { type: 'org', orgId: 'o1', plan: 'galaxy' }],
	])('rejects %s', async (_n, body) => {
		expect((await go(body)).status).toBe(400);
		expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
	});
	it('explains a missing Stripe price instead of failing silently', async () => {
		db = createFakeDb({ 'users/u1': {} });
		const res = await go({ tier: 'lite' });
		expect(res.status).toBe(400);
		expect((await res.json()).error).toContain('lite_monthly');
	});
	it('finds a price by config_id when none is cached', async () => {
		db = createFakeDb({ 'users/u1': {} });
		stripe.prices.list.mockResolvedValue({ data: [{ id: 'price_found', metadata: { config_id: 'pro_yearly' } }] });
		await go({ tier: 'pro', interval: 'year' });
		expect(stripe.checkout.sessions.create.mock.calls[0][0].line_items[0].price).toBe('price_found');
	});
	it('blocks users on legacy platform billing with a support message', async () => {
		db.store.set('users/u1', { legacyPlatformBilling: true });
		const res = await go({ tier: 'lite' });
		expect(res.status).toBe(409);
		expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
	});
});

describe('new individual subscription', () => {
	it('creates a subscription checkout on the connected account with ownership metadata', async () => {
		const res = await go({ tier: 'lite' });
		expect(await res.json()).toEqual({ url: 'https://checkout.stripe.test/s' });
		const [params, opts] = stripe.checkout.sessions.create.mock.calls[0];
		expect(opts).toEqual({ stripeAccount: 'acct_t' });
		expect(params).toMatchObject({
			mode: 'subscription', customer: 'cus_1', line_items: [{ price: 'price_lite', quantity: 1 }], allow_promotion_codes: true,
			metadata: { uid: 'u1', type: 'individual', tier: 'lite', orgId: '', plan: '' },
			success_url: 'https://omniplot.app/settings?tab=billing&checkout=success', cancel_url: 'https://omniplot.app/pricing',
		});
		expect(params.subscription_data.metadata).toEqual(params.metadata);
	});
	it('uses the yearly price for a yearly interval', async () => {
		await go({ tier: 'lite', interval: 'year' });
		expect(stripe.checkout.sessions.create.mock.calls[0][0].line_items[0].price).toBe('price_lite_y');
	});
	it('resubscribes cleanly when the stored subscription already ended', async () => {
		db.store.set('users/u1', { subscription: { stripeSubscriptionId: 'sub_old', status: 'canceled' } });
		stripe.subscriptions.retrieve.mockResolvedValue(liveSub({ status: 'canceled' }));
		await go({ tier: 'pro' });
		expect(stripe.subscriptions.update).not.toHaveBeenCalled();
		expect(stripe.checkout.sessions.create).toHaveBeenCalled();
	});
	it('works for a user with no Stripe customer yet', async () => {
		getConnectedCustomerId.mockResolvedValue(null);
		await go({ tier: 'lite' });
		expect(stripe.checkout.sessions.create.mock.calls[0][0].customer).toBeUndefined();
	});
});

describe('changing an existing individual plan', () => {
	beforeEach(() => {
		db.store.set('users/u1', { subscription: { stripeSubscriptionId: 'sub_1' } });
		stripe.subscriptions.retrieve.mockResolvedValue(liveSub());
	});
	it('upgrades in place with proration and syncs, instead of opening a second checkout', async () => {
		const res = await go({ tier: 'pro' });
		expect(await res.json()).toEqual({ url: 'https://omniplot.app/settings?tab=billing&checkout=success', updated: true });
		expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', expect.objectContaining({
			items: [{ id: 'si_1', price: 'price_pro' }], proration_behavior: 'always_invoice', payment_behavior: 'error_if_incomplete',
			metadata: { uid: 'u1', type: 'individual', tier: 'pro' },
		}), { stripeAccount: 'acct_t' });
		expect(syncSubscriptionToFirestore).toHaveBeenCalled();
		expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
	});
	it('refuses to switch to the plan they are already on', async () => {
		const res = await go({ tier: 'lite' });
		expect(res.status).toBe(400);
		expect((await res.json()).error).toMatch(/already on this plan/);
	});
	it('refuses while billing is paused', async () => {
		stripe.subscriptions.retrieve.mockResolvedValue(liveSub({ pause_collection: { behavior: 'void' } }));
		const res = await go({ tier: 'pro' });
		expect(res.status).toBe(400);
		expect((await res.json()).error).toMatch(/paused/);
		expect(stripe.subscriptions.update).not.toHaveBeenCalled();
	});
	it('clears a scheduled cancel — in-app style — with only cancel_at_period_end', async () => {
		stripe.subscriptions.retrieve.mockResolvedValue(liveSub({ cancel_at_period_end: true, cancel_at: 1800000000 }));
		await go({ tier: 'pro' });
		const params = stripe.subscriptions.update.mock.calls[0][1];
		expect(params.cancel_at_period_end).toBe(false);
		expect(params).not.toHaveProperty('cancel_at');
	});
	it('clears a portal-style fixed cancel_at too, so the upgraded plan is not cancelled anyway', async () => {
		stripe.subscriptions.retrieve.mockResolvedValue(liveSub({ cancel_at: 1800000000 }));
		await go({ tier: 'pro' });
		const params = stripe.subscriptions.update.mock.calls[0][1];
		expect(params.cancel_at).toBe('');
		expect(params).not.toHaveProperty('cancel_at_period_end');
	});
	it('leaves cancel fields out when nothing is scheduled', async () => {
		await go({ tier: 'pro' });
		const params = stripe.subscriptions.update.mock.calls[0][1];
		expect(params).not.toHaveProperty('cancel_at');
		expect(params).not.toHaveProperty('cancel_at_period_end');
	});
});

describe('team checkout', () => {
	const org = { type: 'org', orgId: 'o1', plan: 'team' };
	it('only the org owner may start or change a team plan', async () => {
		verifyIdToken.mockResolvedValue('m1');
		expect((await go(org)).status).toBe(403);
		verifyIdToken.mockResolvedValue('stranger');
		expect((await go(org)).status).toBe(403);
		expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
	});
	it('creates a team checkout returning to the Team tab with org metadata', async () => {
		await go(org);
		const params = stripe.checkout.sessions.create.mock.calls[0][0];
		expect(params).toMatchObject({
			line_items: [{ price: 'price_team', quantity: 1 }], metadata: { uid: 'u1', type: 'org', orgId: 'o1', plan: 'team' },
			success_url: 'https://omniplot.app/settings?tab=team&checkout=success', cancel_url: 'https://omniplot.app/settings?tab=team',
		});
	});
	it('reuses a valid org customer and drops one that no longer resolves', async () => {
		db.store.set('orgs/o1', { ownerId: 'u1', stripeCustomerId: 'cus_org' });
		await go(org);
		expect(stripe.checkout.sessions.create.mock.calls[0][0].customer).toBe('cus_org');
		stripe.customers.retrieve.mockRejectedValue(new Error('No such customer'));
		await go(org);
		expect(stripe.checkout.sessions.create.mock.calls[1][0].customer).toBeUndefined();
	});
	it('changes the plan in place when the team already has a live subscription', async () => {
		db.store.set('orgs/o1', { ownerId: 'u1', stripeSubscriptionId: 'sub_org', stripeCustomerId: 'cus_org' });
		stripe.subscriptions.retrieve.mockResolvedValue(liveSub({ id: 'sub_org', metadata: { orgId: 'o1' }, cancel_at: 1800000000 }));
		const res = await go(org);
		expect(await res.json()).toMatchObject({ updated: true, url: 'https://omniplot.app/settings?tab=team&checkout=success' });
		const params = stripe.subscriptions.update.mock.calls[0][1];
		expect(params).toMatchObject({ cancel_at: '', metadata: expect.objectContaining({ type: 'org', orgId: 'o1', plan: 'team' }) });
		expect(syncSubscriptionToFirestore).toHaveBeenCalled();
	});
	it('finds a live team subscription by customer, and refuses the same plan', async () => {
		db.store.set('orgs/o1', { ownerId: 'u1', stripeCustomerId: 'cus_org' });
		stripe.subscriptions.list.mockResolvedValue({ data: [{ ...liveSub({ metadata: { orgId: 'o1' } }), items: { data: [{ id: 'si', price: { id: 'price_team' } }] } }] });
		const res = await go(org);
		expect(res.status).toBe(400);
		expect((await res.json()).error).toMatch(/already on this plan/);
	});
});

describe('errors', () => {
	it('passes Stripe errors through with their status', async () => {
		stripe.checkout.sessions.create.mockRejectedValue(new Stripe.errors.StripeError({ message: 'Invalid price', type: 'invalid_request_error', statusCode: 400 } as never));
		const res = await go({ tier: 'lite' });
		expect(res.status).toBe(400);
		expect((await res.json()).error).toBe('Invalid price');
	});
	it('logs unexpected errors and returns a generic 500', async () => {
		stripe.checkout.sessions.create.mockRejectedValue(new Error('kaboom'));
		const res = await go({ tier: 'lite' });
		expect(res.status).toBe(500);
		expect((await res.json()).error).toMatch(/Unexpected server error/);
		expect(logServerError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ route: '/api/billing/checkout' }));
	});
});
