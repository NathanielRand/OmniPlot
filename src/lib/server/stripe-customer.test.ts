import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeDb, type FakeDb } from '../../test/firestore-fake';

let db: FakeDb;
const stripe = vi.hoisted(() => ({ customers: { retrieve: vi.fn(), create: vi.fn() } }));
vi.mock('$lib/server/firebase-admin', async () => (await import('../../test/firestore-fake')).adminModule(() => db));
vi.mock('$lib/server/stripe', () => ({ stripe, connectedAccount: { stripeAccount: 'acct_test' } }));

import { getConnectedCustomerId } from './stripe-customer';

beforeEach(() => { stripe.customers.retrieve.mockReset(); stripe.customers.create.mockReset(); });

describe('getConnectedCustomerId', () => {
	it('returns a stored customer that resolves on the connected account', async () => {
		db = createFakeDb({ 'users/u': { subscription: { stripeCustomerId: 'cus_1' } } });
		stripe.customers.retrieve.mockResolvedValue({ id: 'cus_1' });
		expect(await getConnectedCustomerId('u')).toBe('cus_1');
		expect(stripe.customers.retrieve).toHaveBeenCalledWith('cus_1', {}, { stripeAccount: 'acct_test' });
	});

	it('moves aside a customer that no longer resolves and returns null by default', async () => {
		db = createFakeDb({ 'users/u': { subscription: { stripeCustomerId: 'cus_old', status: 'active' } } });
		stripe.customers.retrieve.mockRejectedValue(new Error('No such customer'));
		expect(await getConnectedCustomerId('u')).toBeNull();
		expect(db.read('users/u')!.subscription).toMatchObject({ stripeCustomerId: null, legacyStripeCustomerId: 'cus_old', status: 'active' });
		expect(stripe.customers.create).not.toHaveBeenCalled();
	});

	it('treats a deleted customer as invalid', async () => {
		db = createFakeDb({ 'users/u': { subscription: { stripeCustomerId: 'cus_del' } } });
		stripe.customers.retrieve.mockResolvedValue({ id: 'cus_del', deleted: true });
		expect(await getConnectedCustomerId('u')).toBeNull();
	});

	it('creates a connected-account customer on demand using the billing email', async () => {
		db = createFakeDb({ 'users/u': { email: 'a@x.com', billingEmail: 'bill@x.com', displayName: 'Sam' } });
		stripe.customers.create.mockResolvedValue({ id: 'cus_new' });
		expect(await getConnectedCustomerId('u', { create: true })).toBe('cus_new');
		expect(stripe.customers.create).toHaveBeenCalledWith({ email: 'bill@x.com', name: 'Sam', metadata: { uid: 'u' } }, { stripeAccount: 'acct_test' });
		expect(db.read('users/u')!.subscription.stripeCustomerId).toBe('cus_new');
	});

	it('replaces a broken stored customer when create is set', async () => {
		db = createFakeDb({ 'users/u': { email: 'a@x.com', subscription: { stripeCustomerId: 'cus_old' } } });
		stripe.customers.retrieve.mockRejectedValue(new Error('gone'));
		stripe.customers.create.mockResolvedValue({ id: 'cus_new' });
		expect(await getConnectedCustomerId('u', { create: true })).toBe('cus_new');
		expect(db.read('users/u')!.subscription).toMatchObject({ stripeCustomerId: 'cus_new', legacyStripeCustomerId: 'cus_old' });
	});

	it('returns null for a user with no customer and no create flag', async () => {
		db = createFakeDb({ 'users/u': {} });
		expect(await getConnectedCustomerId('u')).toBeNull();
		expect(stripe.customers.retrieve).not.toHaveBeenCalled();
	});
});
