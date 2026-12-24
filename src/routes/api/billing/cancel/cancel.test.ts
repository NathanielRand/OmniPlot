import { beforeEach, describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import { createFakeDb, jsonRequest, type FakeDb } from '../../../../test/firestore-fake';

let db: FakeDb;
const stripe = vi.hoisted(() => ({ subscriptions: { update: vi.fn(), retrieve: vi.fn(), cancel: vi.fn(), list: vi.fn() } }));
const verifyIdToken = vi.hoisted(() => vi.fn());
vi.mock('firebase-admin/firestore', async () => (await import('../../../../test/firestore-fake')).firestoreModule);
vi.mock('$lib/server/stripe', () => ({ stripe, connectedAccount: { stripeAccount: 'acct_test' } }));
vi.mock('$lib/server/firebase-admin', async () => (await import('../../../../test/firestore-fake')).adminModule(() => db, { verifyIdToken }));

import { POST, PUT, DELETE } from './+server';

const run = (h: typeof POST, body?: unknown) => h({ request: jsonRequest('POST', body) } as never);
const sub = (over: Record<string, unknown> = {}) => ({ status: 'active', cancel_at_period_end: false, cancel_at: null, ...over });
const stripeErr = (status: number, message: string) => new Stripe.errors.StripeError({ message, type: 'api_error', statusCode: status } as never);

beforeEach(() => {
	db = createFakeDb({
		'users/u1': { tier: 'pro', subscription: { stripeSubscriptionId: 'sub_1', status: 'active' } },
		'orgs/o1': { ownerId: 'u1', stripeSubscriptionId: 'sub_org', subscriptionStatus: 'active' },
		'orgs/o1/members/u1': { role: 'owner' },
		'orgs/o1/members/m1': { role: 'manager' },
		'users/m1': { tier: 'pro' },
	});
	Object.values(stripe.subscriptions).forEach((f) => f.mockReset().mockResolvedValue({}));
	verifyIdToken.mockReset().mockResolvedValue('u1');
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('auth and target resolution', () => {
	it.each([['POST', POST], ['PUT', PUT], ['DELETE', DELETE]] as const)('%s requires sign-in', async (_n, h) => {
		verifyIdToken.mockResolvedValue(null);
		expect((await run(h)).status).toBe(401);
		expect(stripe.subscriptions.update).not.toHaveBeenCalled();
	});

	it('404s when the user has no subscription', async () => {
		db = createFakeDb({ 'users/u1': {} });
		expect((await run(POST)).status).toBe(404);
	});

	it('finds an older subscription by customer, but never a team subscription or someone else\'s', async () => {
		db = createFakeDb({ 'users/u1': { subscription: { stripeCustomerId: 'cus_1' } } });
		stripe.subscriptions.list.mockResolvedValue({ data: [
			{ id: 'sub_team', metadata: { type: 'org', orgId: 'o' } },
			{ id: 'sub_other', metadata: { uid: 'someone-else' } },
			{ id: 'sub_mine', metadata: { uid: 'u1' } },
		] });
		expect((await run(POST)).status).toBe(200);
		expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_mine', { cancel_at_period_end: true }, { stripeAccount: 'acct_test' });
	});

	it('404s when the only customer subscription is a team one', async () => {
		db = createFakeDb({ 'users/u1': { subscription: { stripeCustomerId: 'cus_1' } } });
		stripe.subscriptions.list.mockResolvedValue({ data: [{ id: 'sub_team', metadata: { type: 'org', orgId: 'o' } }] });
		expect((await run(POST)).status).toBe(404);
	});
});

describe('POST — cancel at period end', () => {
	it('schedules the cancel in Stripe and writes through to the user', async () => {
		expect((await run(POST)).status).toBe(200);
		expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', { cancel_at_period_end: true }, { stripeAccount: 'acct_test' });
		expect(db.read('users/u1')).toMatchObject({ tier: 'pro', subscription: { cancelAtPeriodEnd: true, status: 'active' } });
	});
	it('never sends email itself (the webhook does)', async () => {
		await run(POST);
		expect(db.ids('billingNotices')).toEqual([]);
	});
});

describe('PUT — cancel immediately', () => {
	it('cancels in Stripe and drops the user to free', async () => {
		expect((await run(PUT)).status).toBe(200);
		expect(stripe.subscriptions.cancel).toHaveBeenCalledWith('sub_1', {}, { stripeAccount: 'acct_test' });
		expect(db.read('users/u1')).toMatchObject({ tier: 'free', subscription: { status: 'canceled', cancelAtPeriodEnd: false, currentPeriodEnd: null } });
	});
	it('keeps an admin on the admin tier', async () => {
		db = createFakeDb({ 'users/u1': { tier: 'admin', subscription: { stripeSubscriptionId: 'sub_1' } } });
		await run(PUT);
		expect(db.read('users/u1')!.tier).toBe('admin');
		expect(db.read('users/u1')!.subscription.status).toBe('canceled');
	});
});

describe('DELETE — undo a scheduled cancel', () => {
	it('clears cancel_at_period_end alone', async () => {
		stripe.subscriptions.retrieve.mockResolvedValue(sub({ cancel_at_period_end: true, cancel_at: 1800000000 }));
		expect((await run(DELETE)).status).toBe(200);
		expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', { cancel_at_period_end: false }, { stripeAccount: 'acct_test' });
		expect(db.read('users/u1')!.subscription.cancelAtPeriodEnd).toBe(false);
	});
	it('clears a portal-style cancel_at alone', async () => {
		stripe.subscriptions.retrieve.mockResolvedValue(sub({ cancel_at: 1800000000 }));
		await run(DELETE);
		expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', { cancel_at: '' }, { stripeAccount: 'acct_test' });
	});
	it('refuses an ended subscription with a 409 and changes nothing', async () => {
		stripe.subscriptions.retrieve.mockResolvedValue(sub({ status: 'canceled' }));
		const res = await run(DELETE);
		expect(res.status).toBe(409);
		expect(stripe.subscriptions.update).not.toHaveBeenCalled();
		expect(db.read('users/u1')!.subscription.cancelAtPeriodEnd).toBeUndefined();
	});
});

describe('team subscriptions', () => {
	const org = { type: 'org', orgId: 'o1' };

	it('lets the owner cancel at period end, write to the org doc and leave the user alone', async () => {
		expect((await run(POST, org)).status).toBe(200);
		expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_org', { cancel_at_period_end: true }, { stripeAccount: 'acct_test' });
		expect(db.read('orgs/o1')).toMatchObject({ cancelAtPeriodEnd: true });
		expect(db.read('users/u1')!.subscription.cancelAtPeriodEnd).toBeUndefined();
	});
	it('cancels the team immediately', async () => {
		await run(PUT, org);
		expect(stripe.subscriptions.cancel).toHaveBeenCalledWith('sub_org', {}, expect.anything());
		expect(db.read('orgs/o1')).toMatchObject({ subscriptionStatus: 'canceled', cancelAtPeriodEnd: false, currentPeriodEnd: null });
		expect(db.read('users/u1')!.tier).toBe('pro');
	});
	it('undoes a team cancel', async () => {
		stripe.subscriptions.retrieve.mockResolvedValue(sub({ cancel_at_period_end: true }));
		await run(DELETE, org);
		expect(db.read('orgs/o1')!.cancelAtPeriodEnd).toBe(false);
	});
	it('forbids non-owners and strangers', async () => {
		verifyIdToken.mockResolvedValue('m1');
		const r1 = await run(POST, org);
		expect(r1.status).toBe(403);
		expect((await r1.json()).error).toMatch(/team owner/);
		verifyIdToken.mockResolvedValue('stranger');
		expect((await run(POST, org)).status).toBe(403);
		expect(stripe.subscriptions.update).not.toHaveBeenCalled();
	});
	it('404s when the org has no subscription, and finds one by customer when only the customer is stored', async () => {
		db = createFakeDb({ 'orgs/o1': { ownerId: 'u1' }, 'orgs/o1/members/u1': { role: 'owner' }, 'users/u1': {} });
		expect((await run(POST, org)).status).toBe(404);
		db = createFakeDb({ 'orgs/o1': { ownerId: 'u1', stripeCustomerId: 'cus_o' }, 'orgs/o1/members/u1': { role: 'owner' }, 'users/u1': {} });
		stripe.subscriptions.list.mockResolvedValue({ data: [{ id: 'sub_x', metadata: { orgId: 'other' } }, { id: 'sub_found', metadata: { orgId: 'o1' } }] });
		expect((await run(POST, org)).status).toBe(200);
		expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_found', expect.anything(), expect.anything());
	});
	it('lets a platform admin manage any team', async () => {
		db.store.set('users/adm', { tier: 'admin' });
		verifyIdToken.mockResolvedValue('adm');
		expect((await run(POST, org)).status).toBe(200);
	});
});

describe('error mapping', () => {
	it('passes Stripe errors through with their status', async () => {
		stripe.subscriptions.update.mockRejectedValue(stripeErr(402, 'Card declined'));
		const res = await run(POST);
		expect(res.status).toBe(402);
		expect(await res.json()).toEqual({ error: 'Card declined' });
		expect(db.read('users/u1')!.subscription.cancelAtPeriodEnd).toBeUndefined();
	});
	it('hides unexpected errors behind a generic 500 per verb', async () => {
		stripe.subscriptions.update.mockRejectedValue(new Error('secret internals'));
		const res = await run(POST);
		expect(res.status).toBe(500);
		expect((await res.json()).error).toBe('Could not cancel subscription.');
		stripe.subscriptions.retrieve.mockRejectedValue(new Error('x'));
		expect((await (await run(DELETE)).json()).error).toBe('Could not reactivate subscription.');
	});
	it('treats an unreadable body as an individual request', async () => {
		const res = await POST({ request: new Request('http://x', { method: 'POST', headers: { authorization: 'Bearer t' }, body: 'not json' }) } as never);
		expect(res.status).toBe(200);
		expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', expect.anything(), expect.anything());
	});
});
