import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeDb, Timestamp, type FakeDb } from '../../test/firestore-fake';

let db: FakeDb;
const stripe = vi.hoisted(() => ({ customers: { list: vi.fn() }, subscriptions: { list: vi.fn(), update: vi.fn() } }));
const getConnectedCustomerId = vi.hoisted(() => vi.fn());
const syncSubscriptionToFirestore = vi.hoisted(() => vi.fn());
vi.mock('$lib/server/firebase-admin', async () => (await import('../../test/firestore-fake')).adminModule(() => db));
vi.mock('$lib/server/stripe', () => ({ stripe, connectedAccount: { stripeAccount: 'acct_t' } }));
vi.mock('$lib/server/stripe-customer', () => ({ getConnectedCustomerId }));
vi.mock('$lib/server/stripe-ledger', () => ({ syncSubscriptionToFirestore }));

import { resyncUserBilling, recentCharges } from './billing-repair';

const sub = (id: string, status: string, metadata: Record<string, string> = {}, created = 1) => ({ id, status, customer: 'cus_1', metadata, created }) as any;

beforeEach(() => {
	db = createFakeDb({ 'users/u1': { tier: 'free', email: 'Sam@X.com', billingEmail: 'bill@x.com' } });
	getConnectedCustomerId.mockReset().mockResolvedValue('cus_1');
	syncSubscriptionToFirestore.mockReset().mockImplementation(async () => { db.store.set('users/u1', { ...db.read('users/u1')!, tier: 'pro' }); return true; });
	stripe.customers.list.mockReset().mockResolvedValue({ data: [] });
	stripe.subscriptions.list.mockReset().mockResolvedValue({ data: [sub('sub_1', 'active', { uid: 'u1' })] });
	stripe.subscriptions.update.mockReset().mockImplementation(async (id: string, p: any) => sub(id, 'active', p.metadata));
});

describe('resyncUserBilling', () => {
	it('re-syncs a live subscription and reports the fix', async () => {
		const r = await resyncUserBilling('u1');
		expect(r).toMatchObject({ tierBefore: 'free', tierAfter: 'pro', note: 'Fixed: free → pro.' });
		expect(r.subscriptions).toEqual([{ id: 'sub_1', status: 'active', customerId: 'cus_1', synced: true, stampedUid: false }]);
	});
	it('looks customers up by login and billing email (lower-cased, de-duplicated)', async () => {
		await resyncUserBilling('u1');
		const emails = stripe.customers.list.mock.calls.map((c) => c[0].email).sort();
		expect(emails).toEqual(['bill@x.com', 'sam@x.com']);
	});
	it('stamps the uid onto subscriptions that lack one before syncing', async () => {
		stripe.subscriptions.list.mockResolvedValue({ data: [sub('sub_1', 'active')] });
		const r = await resyncUserBilling('u1');
		expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', { metadata: { uid: 'u1' } }, { stripeAccount: 'acct_t' });
		expect(r.subscriptions[0].stampedUid).toBe(true);
	});
	it('never touches a subscription that belongs to someone else', async () => {
		stripe.subscriptions.list.mockResolvedValue({ data: [sub('sub_x', 'active', { uid: 'someone-else' })] });
		const r = await resyncUserBilling('u1');
		expect(r.subscriptions[0]).toMatchObject({ synced: false, stampedUid: false });
		expect(syncSubscriptionToFirestore).not.toHaveBeenCalled();
		expect(stripe.subscriptions.update).not.toHaveBeenCalled();
	});
	it('syncs live subscriptions last so they win over older dead ones', async () => {
		stripe.subscriptions.list.mockResolvedValue({ data: [sub('live', 'active', { uid: 'u1' }, 5), sub('dead', 'canceled', { uid: 'u1' }, 9), sub('old', 'canceled', { uid: 'u1' }, 2)] });
		await resyncUserBilling('u1');
		expect(syncSubscriptionToFirestore.mock.calls.map((c) => c[0].id)).toEqual(['old', 'dead', 'live']);
	});
	it('explains the empty and inactive cases', async () => {
		stripe.subscriptions.list.mockResolvedValue({ data: [] });
		expect((await resyncUserBilling('u1')).note).toMatch(/No subscriptions found/);
		stripe.subscriptions.list.mockResolvedValue({ data: [sub('s', 'canceled', { uid: 'u1' })] });
		syncSubscriptionToFirestore.mockResolvedValue(true);
		expect((await resyncUserBilling('u1')).note).toMatch(/Only inactive subscriptions/);
	});
	it('says so when already in sync', async () => {
		db.store.set('users/u1', { tier: 'pro', email: 'a@x.com' });
		expect((await resyncUserBilling('u1')).note).toBe('Already in sync (pro).');
	});
	it('handles a user with no customer and no emails', async () => {
		db = createFakeDb({ 'users/u1': {} });
		getConnectedCustomerId.mockResolvedValue(null);
		stripe.subscriptions.list.mockClear();
		const r = await resyncUserBilling('u1');
		expect(stripe.customers.list).not.toHaveBeenCalled();
		expect(stripe.subscriptions.list).not.toHaveBeenCalled();
		expect(r.subscriptions).toEqual([]);
	});
});

describe('recentCharges', () => {
	const t = (ms: number, over: Record<string, unknown> = {}) => ({ uid: 'u1', amount: 2900, currency: 'usd', status: 'succeeded', created: Timestamp.fromMillis(ms), ...over });
	const H = 3600_000;
	it('returns newest first, scoped to the user', async () => {
		db = createFakeDb({ 'transactions/a': t(1000), 'transactions/b': t(2000 + 100 * H), 'transactions/c': t(5000, { uid: 'other' }) });
		expect((await recentCharges('u1')).map((r) => r.id)).toEqual(['b', 'a']);
	});
	it('flags a same-amount charge within 72 hours as a possible duplicate', async () => {
		db = createFakeDb({ 'transactions/a': t(0), 'transactions/b': t(10 * H) });
		const rows = await recentCharges('u1');
		expect(rows.find((r) => r.id === 'b')!.possibleDuplicate).toBe(true);
		expect(rows.find((r) => r.id === 'a')!.possibleDuplicate).toBe(false);
	});
	it('does not flag charges outside the window, of different amounts, failed, or already refunded', async () => {
		db = createFakeDb({
			'transactions/a': t(0), 'transactions/far': t(100 * H), 'transactions/amt': t(1 * H, { amount: 500 }),
			'transactions/failed': t(2 * H, { status: 'failed' }), 'transactions/refunded': t(3 * H, { amountRefunded: 2900 }),
		});
		const rows = await recentCharges('u1');
		expect(rows.filter((r) => r.possibleDuplicate)).toEqual([]);
	});
	it('does not treat a failed earlier charge as a duplicate source, and applies defaults', async () => {
		db = createFakeDb({ 'transactions/f': t(0, { status: 'failed' }), 'transactions/b': t(1 * H), 'transactions/bare': { uid: 'u1' } });
		const rows = await recentCharges('u1');
		expect(rows.find((r) => r.id === 'b')!.possibleDuplicate).toBe(false);
		expect(rows.find((r) => r.id === 'bare')).toMatchObject({ amount: 0, currency: 'usd', status: 'succeeded', created: 0 });
	});
	it('caps the list at 12', async () => {
		db = createFakeDb(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`transactions/t${i}`, t(i * 1000)])));
		expect(await recentCharges('u1')).toHaveLength(12);
	});
});
