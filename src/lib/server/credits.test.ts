import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeDb, type FakeDb } from '../../test/firestore-fake';

let db: FakeDb;
const stripe = vi.hoisted(() => ({
	subscriptions: { list: vi.fn(), update: vi.fn(), retrieve: vi.fn() },
	coupons: { create: vi.fn(), del: vi.fn() },
}));
const getConnectedCustomerId = vi.hoisted(() => vi.fn());
vi.mock('firebase-admin/firestore', async () => (await import('../../test/firestore-fake')).firestoreModule);
vi.mock('$lib/server/firebase-admin', async () => (await import('../../test/firestore-fake')).adminModule(() => db));
vi.mock('$lib/server/stripe', () => ({ stripe, connectedAccount: { stripeAccount: 'acct_t' } }));
vi.mock('$lib/server/stripe-customer', () => ({ getConnectedCustomerId }));

import { applyCredit, reverseCredit, getCreditSummary, getPendingFreeMonths, getCreditNotices, dismissCreditNotice, fmtCents, CreditError } from './credits';

const admin = { uid: 'adm', name: 'Admin' };
const sub = (over: Record<string, unknown> = {}, price: Record<string, unknown> = {}) => ({
	id: 'sub_1', status: 'active', cancel_at_period_end: false, discounts: [],
	items: { data: [{ quantity: 1, price: { unit_amount: 2900, currency: 'usd', nickname: null, recurring: { interval: 'month', interval_count: 1 }, ...price } }] },
	...over,
});

beforeEach(() => {
	db = createFakeDb();
	Object.values(stripe.subscriptions).forEach((f) => f.mockReset());
	Object.values(stripe.coupons).forEach((f) => f.mockReset());
	getConnectedCustomerId.mockReset().mockResolvedValue('cus_1');
	stripe.subscriptions.list.mockResolvedValue({ data: [sub()] });
	stripe.coupons.create.mockResolvedValue({ id: 'coup_1' });
	stripe.subscriptions.update.mockResolvedValue({});
	stripe.coupons.del.mockResolvedValue({});
});

describe('fmtCents', () => {
	it('formats currency', () => { expect(fmtCents(2900)).toBe('$29.00'); expect(fmtCents(150, 'usd')).toBe('$1.50'); });
});

describe('applyCredit', () => {
	it('gives one free month as a once-only 100% coupon on a monthly plan', async () => {
		const rec = await applyCredit({ uid: 'u', months: 1, reason: 'goodwill', admin });
		expect(stripe.coupons.create.mock.calls[0][0]).toMatchObject({ percent_off: 100, duration: 'once', name: '1 month on us', max_redemptions: 1 });
		expect(rec).toMatchObject({ label: '1 month on us', valueCents: 2900, months: 1, status: 'applied', subscriptionId: 'sub_1', couponId: 'coup_1' });
		expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', { discounts: [{ coupon: 'coup_1' }] }, expect.objectContaining({ stripeAccount: 'acct_t' }));
		expect(db.ids('billingCredits')).toHaveLength(1);
	});

	it('repeats the coupon for several months on a monthly plan', async () => {
		await applyCredit({ uid: 'u', months: 3, reason: 'goodwill', admin });
		expect(stripe.coupons.create.mock.calls[0][0]).toMatchObject({ percent_off: 100, duration: 'repeating', duration_in_months: 3, name: '3 months on us' });
	});

	it('uses a fixed amount (N x monthly value) on yearly plans, never 100% off', async () => {
		stripe.subscriptions.list.mockResolvedValue({ data: [sub({}, { unit_amount: 24000, recurring: { interval: 'year', interval_count: 1 } })] });
		await applyCredit({ uid: 'u', months: 2, reason: 'other', admin });
		const p = stripe.coupons.create.mock.calls[0][0];
		expect(p).toMatchObject({ amount_off: 4000, currency: 'usd', duration: 'once' });
		expect(p.percent_off).toBeUndefined();
	});

	it('clamps months to 1..12', async () => {
		await applyCredit({ uid: 'u', months: 99, reason: 'other', admin });
		expect(stripe.coupons.create.mock.calls[0][0].duration_in_months).toBe(12);
	});

	it('supports a custom amount and rejects zero, negative and over-limit amounts', async () => {
		await applyCredit({ uid: 'u', amountCents: 500, reason: 'billing_error', admin });
		expect(stripe.coupons.create.mock.calls[0][0]).toMatchObject({ amount_off: 500, name: '$5.00 off on us' });
		await expect(applyCredit({ uid: 'u', amountCents: 0, reason: 'other', admin })).rejects.toThrow(/greater than zero/);
		await expect(applyCredit({ uid: 'u', amountCents: -5, reason: 'other', admin })).rejects.toThrow(CreditError);
		await expect(applyCredit({ uid: 'u', amountCents: 100_001, reason: 'other', admin })).rejects.toThrow(/\$1,000/);
	});

	it('refuses with no live subscription, or one that is set to cancel', async () => {
		stripe.subscriptions.list.mockResolvedValue({ data: [sub({ status: 'canceled' })] });
		await expect(applyCredit({ uid: 'u', months: 1, reason: 'other', admin })).rejects.toThrow(/no active subscription/);
		stripe.subscriptions.list.mockResolvedValue({ data: [sub({ cancel_at_period_end: true })] });
		await expect(applyCredit({ uid: 'u', months: 1, reason: 'other', admin })).rejects.toThrow(/set to cancel/);
		getConnectedCustomerId.mockResolvedValue(null);
		await expect(applyCredit({ uid: 'u', months: 1, reason: 'other', admin })).rejects.toThrow(/no active subscription/);
	});

	it('is idempotent per ticket: a second grant for the same ticket is a 409', async () => {
		await applyCredit({ uid: 'u', months: 1, reason: 'service_issue', ticketId: 't1', admin });
		await expect(applyCredit({ uid: 'u', months: 1, reason: 'service_issue', ticketId: 't1', admin })).rejects.toMatchObject({ status: 409 });
		expect(stripe.coupons.create).toHaveBeenCalledTimes(1);
		expect(stripe.coupons.create.mock.calls[0][1]).toMatchObject({ idempotencyKey: 'credit-coupon-ticket-t1' });
	});

	it('allows a new grant for a ticket once the earlier credit was reversed', async () => {
		db = createFakeDb({ 'billingCredits/old': { ticketId: 't1', status: 'reversed' } });
		await expect(applyCredit({ uid: 'u', months: 1, reason: 'other', ticketId: 't1', admin })).resolves.toBeTruthy();
	});

	it('keeps existing discounts on the subscription and truncates long notes', async () => {
		stripe.subscriptions.list.mockResolvedValue({ data: [sub({ discounts: [{ id: 'di_old', source: { coupon: 'x' } }, 'di_str'] })] });
		const rec = await applyCredit({ uid: 'u', months: 1, reason: 'other', note: 'n'.repeat(900), admin });
		expect(stripe.subscriptions.update.mock.calls[0][1]).toEqual({ discounts: [{ discount: 'di_old' }, { discount: 'di_str' }, { coupon: 'coup_1' }] });
		expect(rec.note).toHaveLength(500);
	});

	it('refuses a subscription whose price cannot be read', async () => {
		stripe.subscriptions.list.mockResolvedValue({ data: [sub({}, { unit_amount: null })] });
		await expect(applyCredit({ uid: 'u', months: 1, reason: 'other', admin })).rejects.toThrow(/read this subscription/);
	});
});

describe('reverseCredit', () => {
	const seed = (status = 'applied') => { db = createFakeDb({ 'billingCredits/c1': { uid: 'u', subscriptionId: 'sub_1', couponId: 'coup_1', status, createdAt: 1 } }); };

	it('404s on an unknown credit and 409s on an already-reversed one', async () => {
		await expect(reverseCredit('nope', admin)).rejects.toMatchObject({ status: 404 });
		seed('reversed');
		await expect(reverseCredit('c1', admin)).rejects.toMatchObject({ status: 409 });
	});

	it('removes only our discount, deletes the coupon and marks the record reversed', async () => {
		seed();
		stripe.subscriptions.retrieve.mockResolvedValue({ discounts: [{ id: 'di_ours', source: { coupon: { id: 'coup_1' } } }, { id: 'di_other', source: { coupon: 'other' } }] });
		const rec = await reverseCredit('c1', admin);
		expect(stripe.subscriptions.update.mock.calls[0][1]).toEqual({ discounts: [{ discount: 'di_other' }] });
		expect(stripe.coupons.del).toHaveBeenCalledWith('coup_1', {}, { stripeAccount: 'acct_t' });
		expect(db.read('billingCredits/c1')).toMatchObject({ status: 'reversed', reversedBy: 'Admin' });
		expect(rec.status).toBe('reversed');
	});

	it('refuses once an invoice used it and marks the record used', async () => {
		seed();
		stripe.subscriptions.retrieve.mockResolvedValue({ discounts: [] });
		await expect(reverseCredit('c1', admin)).rejects.toMatchObject({ status: 409 });
		expect(db.read('billingCredits/c1')!.status).toBe('used');
		expect(stripe.subscriptions.update).not.toHaveBeenCalled();
	});

	it('still reverses when deleting the coupon fails', async () => {
		seed();
		stripe.subscriptions.retrieve.mockResolvedValue({ discounts: [{ id: 'di', source: { coupon: 'coup_1' } }] });
		stripe.coupons.del.mockRejectedValue(new Error('already gone'));
		await expect(reverseCredit('c1', admin)).resolves.toMatchObject({ status: 'reversed' });
	});
});

describe('getCreditSummary', () => {
	it('summarises the live subscription and pending credits, newest first', async () => {
		db = createFakeDb({
			'billingCredits/a': { uid: 'u', status: 'applied', subscriptionId: 'sub_1', couponId: 'coup_1', label: '1 month on us', createdAt: 1000 },
			'billingCredits/b': { uid: 'u', status: 'applied', subscriptionId: 'sub_1', couponId: 'coup_gone', label: 'old', createdAt: 2000 },
		});
		stripe.subscriptions.list.mockResolvedValue({ data: [sub({ discounts: [{ id: 'di', source: { coupon: 'coup_1' } }] })] });
		const s = await getCreditSummary('u');
		expect(s.subscription).toMatchObject({ id: 'sub_1', monthValueCents: 2900, monthly: true, planLabel: 'monthly plan', cancelAtPeriodEnd: false });
		expect(s.history.map((h) => h.id)).toEqual(['b', 'a']);
		expect(s.history.find((h) => h.id === 'b')!.status).toBe('used');
		expect(s.pending.map((p) => p.id)).toEqual(['a']);
	});

	it('degrades to no subscription when Stripe fails, treating applied credits as used', async () => {
		db = createFakeDb({ 'billingCredits/a': { uid: 'u', status: 'applied', subscriptionId: 'sub_1', couponId: 'c', createdAt: 1 } });
		stripe.subscriptions.list.mockRejectedValue(new Error('stripe down'));
		const s = await getCreditSummary('u');
		expect(s.subscription).toBeNull();
		expect(s.history[0].status).toBe('used');
	});

	it('converts yearly and weekly prices into a monthly value', async () => {
		stripe.subscriptions.list.mockResolvedValue({ data: [sub({}, { unit_amount: 12000, recurring: { interval: 'year', interval_count: 1 }, nickname: 'Pro Yearly' })] });
		const s = await getCreditSummary('u');
		expect(s.subscription).toMatchObject({ monthValueCents: 1000, monthly: false, planLabel: 'Pro Yearly' });
	});
});

describe('getPendingFreeMonths', () => {
	it('lists only omniplot credit coupons by name', async () => {
		stripe.subscriptions.list.mockResolvedValue({ data: [sub({ discounts: [
			{ source: { coupon: { id: 'a', name: '2 months on us', metadata: { omniplotCredit: '1' } } } },
			{ source: { coupon: { id: 'b', name: 'Promo', metadata: {} } } },
			{ source: { coupon: { id: 'c', name: null, metadata: { omniplotCredit: '1' } } } },
			'di_string',
		] })] });
		expect(await getPendingFreeMonths('u')).toEqual(['2 months on us', 'Free month']);
	});
	it('is empty without a live subscription', async () => {
		getConnectedCustomerId.mockResolvedValue(null);
		expect(await getPendingFreeMonths('u')).toEqual([]);
	});
});

describe('credit notices', () => {
	beforeEach(() => {
		db = createFakeDb({
			'billingCredits/a': { uid: 'u', status: 'applied', label: 'A', months: 1, createdAt: 1 },
			'billingCredits/b': { uid: 'u', status: 'reversed', label: 'B', createdAt: 2 },
			'billingCredits/c': { uid: 'u', status: 'used', label: 'C', months: 2, createdAt: 3 },
			'billingCredits/d': { uid: 'u', status: 'used', label: 'D', createdAt: 4, noticeDismissedAt: 5 },
			'billingCredits/e': { uid: 'other', status: 'applied', label: 'E', createdAt: 6 },
		});
	});
	it('shows undismissed, non-reversed notices newest first for that user only', async () => {
		expect((await getCreditNotices('u')).map((n) => n.id)).toEqual(['c', 'a']);
	});
	it('dismisses only your own notice', async () => {
		await dismissCreditNotice('other', 'a');
		expect(db.read('billingCredits/a')!.noticeDismissedAt).toBeUndefined();
		await dismissCreditNotice('u', 'a');
		expect(db.read('billingCredits/a')!.noticeDismissedAt).toBeTruthy();
		await expect(dismissCreditNotice('u', 'missing')).resolves.toBeUndefined();
	});
});
