import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeDb, Timestamp, type FakeDb } from '../../test/firestore-fake';

let db: FakeDb;
const stripe = vi.hoisted(() => ({ customers: { retrieve: vi.fn() } }));
vi.mock('firebase-admin/firestore', async () => (await import('../../test/firestore-fake')).firestoreModule);
vi.mock('$lib/server/firebase-admin', async () => (await import('../../test/firestore-fake')).adminModule(() => db));
vi.mock('$lib/server/stripe', () => ({ stripe, connectedAccount: { stripeAccount: 'acct_t' } }));

import {
	tierFromSubscription, orgPlanFromSubscription, syncSubscriptionToFirestore, attributeUid, chargeToRow, upsertTransaction,
} from './stripe-ledger';

const T = 1_800_000_000;
const sub = (over: Record<string, any> = {}, price: Record<string, any> = {}) => ({
	id: 'sub_1', status: 'active', customer: 'cus_1', metadata: { uid: 'u1' }, cancel_at_period_end: false, cancel_at: null,
	pause_collection: null, trial_end: null,
	items: { data: [{ current_period_end: T, price: { id: 'price_1', metadata: { tier: 'pro' }, ...price } }] },
	...over,
}) as any;

beforeEach(() => { db = createFakeDb({ 'users/u1': { email: 'u@x.com', tier: 'free' } }); stripe.customers.retrieve.mockReset(); });

describe('tierFromSubscription', () => {
	it('prefers the price metadata tier', async () => expect(await tierFromSubscription(sub())).toBe('pro'));
	it('falls back to configured price ids in settings', async () => {
		db = createFakeDb({ 'settings/platform': { plans: { lite: { stripePriceId: 'price_L', stripeYearlyPriceId: 'price_LY' } } } });
		expect(await tierFromSubscription(sub({}, { id: 'price_LY', metadata: {} }))).toBe('lite');
	});
	it('falls back to the config_id convention, then subscription metadata', async () => {
		expect(await tierFromSubscription(sub({}, { id: 'p', metadata: { config_id: 'pro_yearly' } }))).toBe('pro');
		expect(await tierFromSubscription(sub({ metadata: { uid: 'u', tier: 'lite' } }, { id: 'p', metadata: {} }))).toBe('lite');
	});
	it('returns null when nothing resolves', async () => {
		expect(await tierFromSubscription(sub({}, { id: 'p', metadata: { tier: 'enterprise' } }))).toBeNull();
	});
});

describe('orgPlanFromSubscription', () => {
	it('reads plan from price metadata with default seats', async () => {
		const r = await orgPlanFromSubscription(sub({}, { metadata: { plan: 'team' } }));
		expect(r).toMatchObject({ plan: 'team' });
		expect(r!.seats).toBeGreaterThan(0);
	});
	it('uses configured price ids and seat counts', async () => {
		db = createFakeDb({ 'settings/platform': { shopPlans: { studio: { stripePriceId: 'price_S', seats: 15 } } } });
		expect(await orgPlanFromSubscription(sub({}, { id: 'price_S', metadata: {} }))).toEqual({ plan: 'studio', seats: 15 });
	});
	it('falls back to subscription metadata, and null when unknown', async () => {
		expect(await orgPlanFromSubscription(sub({ metadata: { uid: 'u', plan: 'starter' } }, { metadata: {} }))).toMatchObject({ plan: 'starter' });
		expect(await orgPlanFromSubscription(sub({}, { metadata: {} }))).toBeNull();
	});
});

describe('syncSubscriptionToFirestore — individual', () => {
	it('ignores subscriptions with no uid', async () => {
		expect(await syncSubscriptionToFirestore(sub({ metadata: {} }))).toBe(false);
	});

	it('grants the paid tier and records the subscription', async () => {
		expect(await syncSubscriptionToFirestore(sub())).toBe(true);
		const u = db.read('users/u1')!;
		expect(u.tier).toBe('pro');
		expect(u.subscription).toMatchObject({ stripeCustomerId: 'cus_1', stripeSubscriptionId: 'sub_1', status: 'active', cancelAtPeriodEnd: false, pausedCollection: false });
		expect(u.subscription.currentPeriodEnd).toEqual(new Date(T * 1000));
	});

	it('treats cancel_at_period_end and cancel_at as a scheduled cancel, using cancel_at as the end date', async () => {
		await syncSubscriptionToFirestore(sub({ cancel_at_period_end: true }));
		expect(db.read('users/u1')!.subscription.cancelAtPeriodEnd).toBe(true);
		await syncSubscriptionToFirestore(sub({ cancel_at: T + 86400 }));
		const s = db.read('users/u1')!.subscription;
		expect(s.cancelAtPeriodEnd).toBe(true);
		expect(s.currentPeriodEnd).toEqual(new Date((T + 86400) * 1000));
	});

	it('drops to free and clears dates on a terminal status', async () => {
		await syncSubscriptionToFirestore(sub({ status: 'canceled', cancel_at_period_end: true }));
		const u = db.read('users/u1')!;
		expect(u.tier).toBe('free');
		expect(u.subscription).toMatchObject({ status: 'canceled', cancelAtPeriodEnd: false, currentPeriodEnd: null });
	});

	it('drops to free while paused, but a past_due user keeps access', async () => {
		await syncSubscriptionToFirestore(sub({ pause_collection: { behavior: 'void' } }));
		expect(db.read('users/u1')).toMatchObject({ tier: 'free', subscription: { pausedCollection: true } });
		await syncSubscriptionToFirestore(sub({ status: 'past_due' }));
		expect(db.read('users/u1')).toMatchObject({ tier: 'pro', subscription: { status: 'past_due', pausedCollection: false } });
	});

	it('never changes an admin tier', async () => {
		db = createFakeDb({ 'users/u1': { email: 'a@x.com', tier: 'admin' } });
		await syncSubscriptionToFirestore(sub());
		expect(db.read('users/u1')!.tier).toBe('admin');
		await syncSubscriptionToFirestore(sub({ status: 'canceled' }));
		expect(db.read('users/u1')!.tier).toBe('admin');
	});

	it('does not recreate a deleted user from a terminal event', async () => {
		db = createFakeDb();
		expect(await syncSubscriptionToFirestore(sub({ status: 'canceled' }))).toBe(false);
		expect(db.read('users/u1')).toBeUndefined();
	});

	it('ignores a stale non-entitled event for a superseded subscription', async () => {
		db = createFakeDb({ 'users/u1': { email: 'a@x.com', tier: 'pro', subscription: { stripeSubscriptionId: 'sub_NEW', status: 'active' } } });
		expect(await syncSubscriptionToFirestore(sub({ id: 'sub_OLD', status: 'canceled' }))).toBe(false);
		expect(db.read('users/u1')).toMatchObject({ tier: 'pro', subscription: { stripeSubscriptionId: 'sub_NEW' } });
	});

	it('backfills a missing email from the Stripe customer, and survives a Stripe failure', async () => {
		db = createFakeDb({ 'users/u1': { tier: 'free' } });
		stripe.customers.retrieve.mockResolvedValue({ email: 'cust@x.com' });
		await syncSubscriptionToFirestore(sub());
		expect(db.read('users/u1')!.email).toBe('cust@x.com');
		db = createFakeDb({ 'users/u1': { tier: 'free' } });
		stripe.customers.retrieve.mockRejectedValue(new Error('x'));
		await expect(syncSubscriptionToFirestore(sub())).resolves.toBe(true);
	});

	it('stores the trial end', async () => {
		await syncSubscriptionToFirestore(sub({ status: 'trialing', trial_end: T }));
		expect(db.read('users/u1')!.subscription.trialEnd).toEqual(new Date(T * 1000));
	});
});

describe('syncSubscriptionToFirestore — org', () => {
	const orgSub = (over: Record<string, any> = {}) => sub({ metadata: { uid: 'owner', type: 'org', orgId: 'o1' }, ...over }, { metadata: { plan: 'team' } });

	it('writes plan, seats and billing state onto the org doc, not the user', async () => {
		db = createFakeDb({ 'orgs/o1': { ownerId: 'owner' } });
		expect(await syncSubscriptionToFirestore(orgSub({ cancel_at_period_end: true }))).toBe(true);
		expect(db.read('orgs/o1')).toMatchObject({ plan: 'team', stripeSubscriptionId: 'sub_1', subscriptionStatus: 'active', cancelAtPeriodEnd: true });
		expect(db.read('users/owner')).toBeUndefined();
	});

	it('keeps the plan when the status is terminal and clears cancel flags', async () => {
		db = createFakeDb({ 'orgs/o1': { ownerId: 'owner', plan: 'team', cancelAtPeriodEnd: true } });
		await syncSubscriptionToFirestore(orgSub({ status: 'canceled' }));
		expect(db.read('orgs/o1')).toMatchObject({ plan: 'team', subscriptionStatus: 'canceled', cancelAtPeriodEnd: false, currentPeriodEnd: null });
	});

	it('does not recreate a deleted org on a terminal event, and ignores superseded subs', async () => {
		db = createFakeDb();
		expect(await syncSubscriptionToFirestore(orgSub({ status: 'canceled' }))).toBe(false);
		db = createFakeDb({ 'orgs/o1': { stripeSubscriptionId: 'sub_NEW' } });
		expect(await syncSubscriptionToFirestore(orgSub({ id: 'sub_OLD', status: 'canceled' }))).toBe(false);
	});
});

describe('attributeUid', () => {
	const charge = (over: Record<string, any> = {}) => ({ metadata: {}, customer: 'cus_1', ...over }) as any;
	it('prefers charge metadata', async () => expect(await attributeUid(charge({ metadata: { uid: 'm' } }))).toBe('m'));
	it('finds the user by customer id, then the org owner', async () => {
		db = createFakeDb({ 'users/a': { subscription: { stripeCustomerId: 'cus_1' } }, 'orgs/o': { stripeCustomerId: 'cus_2', ownerId: 'own' } });
		expect(await attributeUid(charge())).toBe('a');
		expect(await attributeUid(charge({ customer: { id: 'cus_2' } }))).toBe('own');
	});
	it('returns null when there is no customer or no match', async () => {
		expect(await attributeUid(charge({ customer: null }))).toBeNull();
		expect(await attributeUid(charge({ customer: 'cus_zzz' }))).toBeNull();
	});
});

describe('chargeToRow / upsertTransaction', () => {
	const base = { id: 'ch_1', customer: 'cus_1', amount: 2900, amount_refunded: 0, currency: 'usd', status: 'succeeded', refunded: false, disputed: false, payment_intent: 'pi_1', created: T, livemode: false, description: 'Pro', billing_details: { email: 'b@x.com' }, receipt_email: 'r@x.com' } as any;
	it('maps a successful charge', () => {
		expect(chargeToRow(base, 'u1')).toMatchObject({ id: 'ch_1', uid: 'u1', customerId: 'cus_1', email: 'b@x.com', amount: 2900, status: 'succeeded', paymentIntentId: 'pi_1', created: new Date(T * 1000) });
	});
	it('derives status: failed, pending, refunded, disputed (dispute wins)', () => {
		expect(chargeToRow({ ...base, status: 'failed' }, null).status).toBe('failed');
		expect(chargeToRow({ ...base, status: 'pending' }, null).status).toBe('pending');
		expect(chargeToRow({ ...base, amount_refunded: 100 }, null).status).toBe('refunded');
		expect(chargeToRow({ ...base, refunded: true, disputed: true }, null).status).toBe('disputed');
	});
	it('falls back for missing fields', () => {
		const r = chargeToRow({ ...base, customer: { id: 'c2' }, payment_intent: { id: 'pi_2' }, billing_details: {}, description: undefined }, null);
		expect(r).toMatchObject({ customerId: 'c2', paymentIntentId: 'pi_2', email: 'r@x.com', description: null });
	});
	it('upserts by charge id with a server timestamp', async () => {
		await upsertTransaction(chargeToRow(base, 'u1'));
		await upsertTransaction({ ...chargeToRow(base, 'u1'), status: 'refunded' });
		expect(db.ids('transactions')).toEqual(['ch_1']);
		expect(db.read('transactions/ch_1')).toMatchObject({ status: 'refunded' });
		expect(db.read('transactions/ch_1')!.updatedAt).toBeInstanceOf(Timestamp);
	});
});
