import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeDb, type FakeDb } from '../../../test/firestore-fake';

let db: FakeDb;
const stripe = vi.hoisted(() => ({ webhooks: { constructEvent: vi.fn() }, subscriptions: { retrieve: vi.fn() }, customers: { retrieve: vi.fn() } }));
const email = vi.hoisted(() => Object.fromEntries(
	['sendCancellationEmail', 'sendPaymentActionRequiredEmail', 'sendPaymentFailedEmail', 'sendPlanEndedEmail', 'sendReactivatedEmail', 'sendReceiptEmail',
		'sendRefundEmail', 'sendTrialEndingEmail', 'sendUpcomingRenewalEmail', 'sendUpgradeEmail'].map((n) => [n, vi.fn().mockResolvedValue(undefined)]),
));
const notice = vi.hoisted(() => ({ sendFinancialNotice: vi.fn(), cardLabelFor: vi.fn().mockResolvedValue('Visa ending 4242') }));
const logServerError = vi.hoisted(() => vi.fn());

vi.mock('$env/static/private', () => ({ STRIPE_CONNECTED_ACCOUNT_ID: ' acct_omni ', STRIPE_WEBHOOK_SECRET: 'whsec_x' }));
vi.mock('firebase-admin/firestore', async () => (await import('../../../test/firestore-fake')).firestoreModule);
vi.mock('$lib/server/firebase-admin', async () => (await import('../../../test/firestore-fake')).adminModule(() => db));
vi.mock('$lib/server/stripe', () => ({ stripe, connectedAccount: { stripeAccount: 'acct_omni' } }));
vi.mock('$lib/server/email', () => email);
vi.mock('$lib/server/log-error', () => ({ logServerError }));
vi.mock('$lib/server/billing-notify', async (orig) => ({ ...(await orig<typeof import('$lib/server/billing-notify')>()), ...notice }));

import { POST } from './+server';

const T = 1_800_000_000;
const sub = (over: Record<string, any> = {}, price: Record<string, any> = {}) => ({
	id: 'sub_1', status: 'active', customer: 'cus_1', metadata: { uid: 'u1' }, cancel_at_period_end: false, cancel_at: null, pause_collection: null, trial_end: null, ended_at: null,
	items: { data: [{ current_period_end: T, price: { id: 'price_1', unit_amount: 2900, currency: 'usd', nickname: 'Pro', metadata: { tier: 'pro' }, ...price } }] },
	...over,
}) as any;

let eventId = 0;
const ev = (type: string, object: any, extra: Record<string, any> = {}) => ({ id: `evt_${++eventId}`, type, account: 'acct_omni', created: T, data: { object, ...(extra.previous_attributes ? { previous_attributes: extra.previous_attributes } : {}) }, ...extra });

async function send(event: any, headers: Record<string, string> = { 'stripe-signature': 'sig' }) {
	stripe.webhooks.constructEvent.mockReturnValue(event);
	return POST({ request: new Request('http://x/webhook/stripe', { method: 'POST', body: '{}', headers }) } as never);
}

beforeEach(() => {
	db = createFakeDb({ 'users/u1': { email: 'u@x.com', tier: 'free', displayName: 'Sam' } });
	eventId = 0;
	stripe.webhooks.constructEvent.mockReset();
	stripe.subscriptions.retrieve.mockReset().mockResolvedValue(sub());
	logServerError.mockReset();
	Object.values(email).forEach((f) => f.mockClear());
	// Run the caller's send() so the email args are observable, and report 'sent'.
	notice.sendFinancialNotice.mockReset().mockImplementation(async (o: any) => { await o.send('u@x.com', 'Sam'); return 'sent'; });
	vi.spyOn(console, 'log').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('request validation', () => {
	it('rejects a missing signature with 400', async () => {
		expect((await send(ev('x', {}), {})).status).toBe(400);
	});
	it('rejects a bad signature, and logs it', async () => {
		stripe.webhooks.constructEvent.mockImplementation(() => { throw new Error('bad sig'); });
		const res = await POST({ request: new Request('http://x', { method: 'POST', body: '{}', headers: { 'stripe-signature': 's' } }) } as never);
		expect(res.status).toBe(400);
		expect(logServerError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ route: 'stripe:signature' }));
	});
	it('skips platform events and other accounts without touching data', async () => {
		const res = await send(ev('customer.subscription.updated', sub(), { account: undefined }));
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ skipped: expect.any(String) });
		expect(db.read('users/u1')!.tier).toBe('free');
		expect((await send(ev('customer.subscription.updated', sub(), { account: 'acct_other' }))).status).toBe(200);
		expect(db.read('users/u1')!.tier).toBe('free');
	});
	it('writes a receipt for processed events, and acknowledges unhandled ones', async () => {
		const e = ev('invoice.created', {});
		expect((await send(e)).status).toBe(200);
		expect(db.read(`webhookReceipts/${e.id}`)).toMatchObject({ type: 'invoice.created' });
		expect((await send(ev('some.new.event', {}))).status).toBe(200);
	});
	it('returns 500 and logs when a handler throws, so Stripe retries', async () => {
		stripe.subscriptions.retrieve.mockRejectedValue(new Error('stripe down'));
		const res = await send(ev('invoice.paid', { id: 'in_1', billing_reason: 'subscription_cycle', amount_paid: 2900, parent: { subscription_details: { subscription: 'sub_1' } } }));
		expect(res.status).toBe(500);
		expect(logServerError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ route: 'stripe:invoice.paid' }));
	});
});

describe('ledger', () => {
	const charge = { id: 'ch_1', customer: 'cus_1', metadata: { uid: 'u1' }, amount: 2900, amount_refunded: 0, currency: 'usd', status: 'succeeded', refunded: false, disputed: false, created: T, livemode: false, payment_intent: 'pi_1' };
	it('upserts transactions from charge events', async () => {
		await send(ev('charge.succeeded', charge));
		expect(db.read('transactions/ch_1')).toMatchObject({ uid: 'u1', amount: 2900, status: 'succeeded' });
	});
	it('marks disputes on the transaction', async () => {
		await send(ev('charge.dispute.created', { id: 'dp_1', charge: 'ch_1', status: 'needs_response', amount: 2900 }));
		expect(db.read('transactions/ch_1')).toMatchObject({ status: 'disputed', disputeId: 'dp_1', disputeAmount: 2900 });
	});
	it('emails the user on a refund, keyed by charge and amount', async () => {
		db = createFakeDb({ 'users/u1': { subscription: { stripeCustomerId: 'cus_1' } } });
		await send(ev('charge.refunded', { ...charge, refunded: true, amount_refunded: 1000 }));
		expect(db.read('transactions/ch_1')!.status).toBe('refunded');
		expect(notice.sendFinancialNotice).toHaveBeenCalledWith(expect.objectContaining({ kind: 'refund', key: 'refund_ch_1_1000', uid: 'u1' }));
		expect(email.sendRefundEmail).toHaveBeenCalledWith('u@x.com', 'Sam', 10, 'usd');
	});
	it('falls back to the org owner for team refunds and honours the legacy dedupe doc', async () => {
		db = createFakeDb({ 'orgs/o1': { stripeCustomerId: 'cus_1', ownerId: 'own' } });
		await send(ev('charge.refunded', { ...charge, amount_refunded: 500 }));
		expect(notice.sendFinancialNotice).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'o1' }));
		notice.sendFinancialNotice.mockClear();
		db = createFakeDb({ 'refundEmails/ch_1': {}, 'users/u1': { subscription: { stripeCustomerId: 'cus_1' } } });
		await send(ev('charge.refunded', { ...charge, amount_refunded: 500 }));
		expect(notice.sendFinancialNotice).not.toHaveBeenCalled();
	});
	it('sends nothing when the refunded customer is unknown', async () => {
		await send(ev('charge.refunded', { ...charge, customer: 'cus_unknown', amount_refunded: 500 }));
		expect(notice.sendFinancialNotice).not.toHaveBeenCalled();
	});
});

describe('subscription lifecycle', () => {
	it('syncs the user and emails a scheduled cancellation exactly off the transition', async () => {
		const s = sub({ cancel_at_period_end: true });
		await send(ev('customer.subscription.updated', s, { previous_attributes: { cancel_at_period_end: false } }));
		expect(db.read('users/u1')).toMatchObject({ tier: 'pro', subscription: { cancelAtPeriodEnd: true } });
		expect(notice.sendFinancialNotice).toHaveBeenCalledWith(expect.objectContaining({ kind: 'cancel_scheduled', uid: 'u1', orgId: null, customerId: 'cus_1' }));
		expect(email.sendCancellationEmail).toHaveBeenCalledWith('u@x.com', 'Sam', expect.any(String), new Date(T * 1000));
	});
	it('emails a reactivation when the cancel is undone', async () => {
		await send(ev('customer.subscription.updated', sub(), { previous_attributes: { cancel_at_period_end: true } }));
		expect(notice.sendFinancialNotice).toHaveBeenCalledWith(expect.objectContaining({ kind: 'reactivated' }));
		expect(email.sendReactivatedEmail).toHaveBeenCalled();
	});
	it('sends nothing for unrelated updates, or for non-updated events', async () => {
		await send(ev('customer.subscription.updated', sub(), { previous_attributes: { default_payment_method: 'pm' } }));
		await send(ev('customer.subscription.created', sub({ cancel_at_period_end: true }), { previous_attributes: { cancel_at_period_end: false } }));
		await send(ev('customer.subscription.paused', sub()));
		await send(ev('customer.subscription.resumed', sub()));
		expect(notice.sendFinancialNotice).not.toHaveBeenCalled();
	});
	it('does not email when the sync wrote nothing (deleted account)', async () => {
		db = createFakeDb();
		await send(ev('customer.subscription.updated', sub({ status: 'canceled', cancel_at_period_end: true }), { previous_attributes: { cancel_at_period_end: false } }));
		expect(notice.sendFinancialNotice).not.toHaveBeenCalled();
	});
	it('routes org subscriptions to the org', async () => {
		db = createFakeDb({ 'orgs/o1': { ownerId: 'u1' } });
		const s = sub({ metadata: { uid: 'u1', type: 'org', orgId: 'o1' }, cancel_at_period_end: true }, { metadata: { plan: 'team' } });
		await send(ev('customer.subscription.updated', s, { previous_attributes: { cancel_at_period_end: false } }));
		expect(db.read('orgs/o1')).toMatchObject({ cancelAtPeriodEnd: true, plan: 'team' });
		expect(notice.sendFinancialNotice).toHaveBeenCalledWith(expect.objectContaining({ kind: 'cancel_scheduled', orgId: 'o1' }));
	});
	it('drops the user to free and sends one plan-ended email on delete', async () => {
		db = createFakeDb({ 'users/u1': { email: 'u@x.com', tier: 'pro' } });
		await send(ev('customer.subscription.deleted', sub({ status: 'canceled', ended_at: T })));
		expect(db.read('users/u1')).toMatchObject({ tier: 'free', subscription: { status: 'canceled', cancelAtPeriodEnd: false } });
		expect(notice.sendFinancialNotice).toHaveBeenCalledWith(expect.objectContaining({ kind: 'plan_ended', key: 'plan_ended_sub_1' }));
		expect(email.sendPlanEndedEmail).toHaveBeenCalledWith('u@x.com', 'Sam', expect.any(String), new Date(T * 1000));
	});
	it('does not email when a stale subscription is deleted', async () => {
		db = createFakeDb({ 'users/u1': { email: 'u@x.com', tier: 'pro', subscription: { stripeSubscriptionId: 'sub_NEW' } } });
		await send(ev('customer.subscription.deleted', sub({ id: 'sub_OLD', status: 'canceled' })));
		expect(notice.sendFinancialNotice).not.toHaveBeenCalled();
		expect(db.read('users/u1')!.tier).toBe('pro');
	});
	it('returns 500 when a notice fails transiently so Stripe redelivers', async () => {
		notice.sendFinancialNotice.mockResolvedValue('failed');
		const res = await send(ev('customer.subscription.deleted', sub({ status: 'canceled' })));
		expect(res.status).toBe(500);
		expect((await res.json()).error).toContain('could not be sent');
	});
	it.each(['rejected', 'duplicate', 'no_recipient'])('does not retry on %s', async (outcome) => {
		notice.sendFinancialNotice.mockResolvedValue(outcome);
		expect((await send(ev('customer.subscription.deleted', sub({ status: 'canceled' })))).status).toBe(200);
	});
});

describe('trial ending', () => {
	it('warns of the upcoming charge', async () => {
		await send(ev('customer.subscription.trial_will_end', sub({ status: 'trialing', trial_end: T })));
		expect(notice.sendFinancialNotice).toHaveBeenCalledWith(expect.objectContaining({ kind: 'trial_ending', key: `trial_ending_sub_1_${T}` }));
		expect(email.sendTrialEndingEmail).toHaveBeenCalledWith('u@x.com', 'Sam', expect.any(String), new Date(T * 1000), 29, 'usd');
	});
	it("doesn't promise a charge for a cancelling or paused trial", async () => {
		await send(ev('customer.subscription.trial_will_end', sub({ trial_end: T, cancel_at_period_end: true })));
		expect(email.sendTrialEndingEmail.mock.calls[0][4]).toBeNull();
		await send(ev('customer.subscription.trial_will_end', sub({ trial_end: T, pause_collection: { behavior: 'void' } })));
		expect(email.sendTrialEndingEmail.mock.calls[1][4]).toBeNull();
	});
	it('ignores a subscription without a trial end', async () => {
		await send(ev('customer.subscription.trial_will_end', sub()));
		expect(notice.sendFinancialNotice).not.toHaveBeenCalled();
	});
});

describe('invoices', () => {
	const inv = (over: Record<string, any> = {}) => ({ id: 'in_1', billing_reason: 'subscription_cycle', amount_due: 2900, amount_paid: 2900, currency: 'usd', period_end: T, next_payment_attempt: T, attempt_count: 1, invoice_pdf: 'https://pdf', hosted_invoice_url: 'https://pay', parent: { subscription_details: { subscription: 'sub_1' } }, lines: { data: [{ description: 'Pro plan' }] }, ...over });

	describe('invoice.upcoming', () => {
		it('emails the upcoming charge with amount, date and card', async () => {
			await send(ev('invoice.upcoming', inv()));
			expect(email.sendUpcomingRenewalEmail).toHaveBeenCalledWith('u@x.com', 'Sam', expect.any(String), 29, 'usd', new Date(T * 1000), 'Visa ending 4242');
		});
		it.each([
			['a paused subscription', { sub: { pause_collection: { behavior: 'void' } } }],
			['a $0 invoice', { inv: { amount_due: 0 } }],
			['a subscription cancelling at period end', { sub: { cancel_at_period_end: true } }],
			['a cancel_at on or before the charge', { sub: { cancel_at: T - 100 } }],
		])('sends nothing for %s', async (_n, o: any) => {
			stripe.subscriptions.retrieve.mockResolvedValue(sub(o.sub ?? {}));
			await send(ev('invoice.upcoming', inv(o.inv ?? {})));
			expect(notice.sendFinancialNotice).not.toHaveBeenCalled();
		});
		it('still warns when a cancel_at is scheduled for after this renewal', async () => {
			stripe.subscriptions.retrieve.mockResolvedValue(sub({ cancel_at: T + 10_000_000 }));
			await send(ev('invoice.upcoming', inv()));
			expect(notice.sendFinancialNotice).toHaveBeenCalled();
		});
		it('does nothing when the invoice has no subscription', async () => {
			await send(ev('invoice.upcoming', inv({ parent: null })));
			expect(notice.sendFinancialNotice).not.toHaveBeenCalled();
		});
	});

	describe('invoice.paid', () => {
		it('sends a receipt keyed by invoice using the line description', async () => {
			await send(ev('invoice.paid', inv()));
			expect(notice.sendFinancialNotice).toHaveBeenCalledWith(expect.objectContaining({ kind: 'receipt', key: 'receipt_in_1' }));
			expect(email.sendReceiptEmail).toHaveBeenCalledWith('u@x.com', 'Sam', 29, 'usd', 'Pro plan', 'https://pdf', new Date(T * 1000));
		});
		it('also reads the legacy invoice.subscription shape', async () => {
			await send(ev('invoice.paid', inv({ parent: undefined, subscription: 'sub_1' })));
			expect(email.sendReceiptEmail).toHaveBeenCalled();
		});
		it('skips the first checkout invoice, $0 invoices, ownerless subs and legacy receipts', async () => {
			await send(ev('invoice.paid', inv({ billing_reason: 'subscription_create' })));
			await send(ev('invoice.paid', inv({ amount_paid: 0 })));
			stripe.subscriptions.retrieve.mockResolvedValue(sub({ metadata: {} }));
			await send(ev('invoice.paid', inv()));
			stripe.subscriptions.retrieve.mockResolvedValue(sub());
			db = createFakeDb({ 'receipts/in_1': {} });
			await send(ev('invoice.paid', inv()));
			expect(notice.sendFinancialNotice).not.toHaveBeenCalled();
		});
	});

	describe('invoice.payment_failed', () => {
		it('marks the user past due and emails once per attempt', async () => {
			stripe.subscriptions.retrieve.mockResolvedValue(sub({ status: 'past_due' }));
			await send(ev('invoice.payment_failed', inv()));
			expect(db.read('users/u1')).toMatchObject({ subscription: { status: 'past_due' } });
			expect(notice.sendFinancialNotice).toHaveBeenCalledWith(expect.objectContaining({ kind: 'payment_failed', key: 'failed_in_1_1' }));
			expect(email.sendPaymentFailedEmail).toHaveBeenCalledWith('u@x.com', 'Sam', expect.any(String), 29, 'usd', new Date(T * 1000), 'Visa ending 4242');
		});
		it('keys a second attempt differently', async () => {
			stripe.subscriptions.retrieve.mockResolvedValue(sub({ status: 'past_due' }));
			await send(ev('invoice.payment_failed', inv({ attempt_count: 2 })));
			expect(notice.sendFinancialNotice.mock.calls[0][0].key).toBe('failed_in_1_2');
		});
		it('does not mark a dead plan past due or email about it', async () => {
			stripe.subscriptions.retrieve.mockResolvedValue(sub({ status: 'canceled' }));
			db = createFakeDb({ 'users/u1': { email: 'u@x.com', tier: 'free', subscription: { status: 'canceled', stripeSubscriptionId: 'sub_1' } } });
			await send(ev('invoice.payment_failed', inv()));
			expect(db.read('users/u1')!.subscription.status).toBe('canceled');
			expect(notice.sendFinancialNotice).not.toHaveBeenCalled();
		});
		it('ignores subscriptions with no uid', async () => {
			stripe.subscriptions.retrieve.mockResolvedValue(sub({ metadata: {} }));
			await send(ev('invoice.payment_failed', inv()));
			expect(notice.sendFinancialNotice).not.toHaveBeenCalled();
		});
	});

	describe('invoice.payment_action_required', () => {
		it('emails with the hosted invoice link', async () => {
			await send(ev('invoice.payment_action_required', inv()));
			expect(email.sendPaymentActionRequiredEmail).toHaveBeenCalledWith('u@x.com', 'Sam', expect.any(String), 29, 'usd', 'https://pay');
			expect(notice.sendFinancialNotice.mock.calls[0][0]).toMatchObject({ kind: 'payment_action_required', key: 'action_in_1' });
		});
	});
});

describe('checkout.session.completed', () => {
	const session = (over: Record<string, any> = {}) => ({ id: 'cs_1', mode: 'subscription', subscription: 'sub_1', metadata: { uid: 'u1', tier: 'pro' }, ...over });
	it('syncs the tier and sends one purchase confirmation keyed by session', async () => {
		await send(ev('checkout.session.completed', session()));
		expect(db.read('users/u1')).toMatchObject({ tier: 'pro', subscription: { stripeSubscriptionId: 'sub_1' } });
		expect(notice.sendFinancialNotice).toHaveBeenCalledWith(expect.objectContaining({ kind: 'purchase_confirmation', key: 'upgrade_cs_1', uid: 'u1' }));
		expect(email.sendUpgradeEmail).toHaveBeenCalledWith('u@x.com', 'Sam', 'Pro', 29, 'usd', new Date(T * 1000));
	});
	it('handles team checkouts', async () => {
		db = createFakeDb({ 'orgs/o1': { ownerId: 'u1' }, 'users/u1': { email: 'u@x.com' } });
		stripe.subscriptions.retrieve.mockResolvedValue(sub({ metadata: {} }, { metadata: { plan: 'studio' } }));
		await send(ev('checkout.session.completed', session({ metadata: { uid: 'u1', type: 'org', orgId: 'o1', plan: 'studio' } })));
		expect(db.read('orgs/o1')).toMatchObject({ plan: 'studio', subscriptionStatus: 'active' });
		expect(email.sendUpgradeEmail.mock.calls[0][2]).toBe('Studio');
	});
	it('ignores non-subscription sessions and sessions with no uid', async () => {
		await send(ev('checkout.session.completed', session({ mode: 'payment' })));
		await send(ev('checkout.session.completed', session({ metadata: {} })));
		expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
	});
});
