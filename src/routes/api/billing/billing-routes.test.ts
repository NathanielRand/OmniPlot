import { beforeEach, describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import { createFakeDb, jsonRequest, type FakeDb } from '../../../test/firestore-fake';

let db: FakeDb;
const stripe = vi.hoisted(() => ({
	billingPortal: { sessions: { create: vi.fn() } },
	paymentMethods: { list: vi.fn(), retrieve: vi.fn(), detach: vi.fn() },
	customers: { retrieve: vi.fn(), update: vi.fn() },
	invoices: { list: vi.fn() },
	setupIntents: { create: vi.fn() },
	checkout: { sessions: { create: vi.fn() } },
}));
const verifyIdToken = vi.hoisted(() => vi.fn());
const getConnectedCustomerId = vi.hoisted(() => vi.fn());
const checkRateLimit = vi.hoisted(() => vi.fn());
const credits = vi.hoisted(() => ({ dismissCreditNotice: vi.fn(), getCreditNotices: vi.fn(), getPendingFreeMonths: vi.fn() }));

vi.mock('$env/static/private', () => ({ STRIPE_CONNECTED_ACCOUNT_ID: 'acct_t' }));
vi.mock('$lib/server/stripe', () => ({ stripe, connectedAccount: { stripeAccount: 'acct_t' } }));
vi.mock('$lib/server/firebase-admin', async () => (await import('../../../test/firestore-fake')).adminModule(() => db, { verifyIdToken }));
vi.mock('$lib/server/stripe-customer', () => ({ getConnectedCustomerId }));
vi.mock('$lib/server/rate-limit', async (orig) => ({ ...(await orig<typeof import('$lib/server/rate-limit')>()), checkRateLimit }));
vi.mock('$lib/server/credits', () => credits);

import * as portal from './portal/+server';
import * as methods from './payment-methods/+server';
import * as invoices from './invoices/+server';
import * as setupIntent from './setup-intent/+server';
import * as setup from './setup/+server';
import * as billingEmail from './email/+server';
import * as credit from './credit/+server';

const ctx = (method: string, body?: unknown, url = 'https://omniplot.app/api/x') => ({ request: jsonRequest(method, body, {}, url), url: new URL(url) }) as never;
const stripeErr = (status = 402, message = 'Card declined') => new Stripe.errors.StripeError({ message, type: 'card_error', statusCode: status } as never);

beforeEach(() => {
	db = createFakeDb({
		'users/u1': { email: 'a@x.com' },
		'orgs/o1': { stripeCustomerId: 'cus_org' }, 'orgs/o1/members/u1': { role: 'owner' }, 'orgs/o1/members/m1': { role: 'manager' },
	});
	verifyIdToken.mockReset().mockResolvedValue('u1');
	getConnectedCustomerId.mockReset().mockResolvedValue('cus_1');
	checkRateLimit.mockReset().mockResolvedValue({ allowed: true, remaining: 5, retryAfterSeconds: 0 });
	Object.values(credits).forEach((f) => f.mockReset());
	for (const group of Object.values(stripe)) for (const fn of Object.values(group)) {
		if (typeof fn === 'function') (fn as ReturnType<typeof vi.fn>).mockReset();
		else for (const inner of Object.values(fn)) (inner as ReturnType<typeof vi.fn>).mockReset();
	}
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

const signedOut = () => verifyIdToken.mockResolvedValue(null);

describe('POST /api/billing/portal', () => {
	beforeEach(() => stripe.billingPortal.sessions.create.mockResolvedValue({ url: 'https://portal' }));
	it('requires sign-in', async () => { signedOut(); expect((await portal.POST(ctx('POST', {}))).status).toBe(401); });
	it('opens the portal for an individual and returns to the billing tab', async () => {
		const res = await portal.POST(ctx('POST', {}));
		expect(await res.json()).toEqual({ url: 'https://portal' });
		expect(stripe.billingPortal.sessions.create).toHaveBeenCalledWith({ customer: 'cus_1', return_url: 'https://omniplot.app/settings?tab=billing' }, { stripeAccount: 'acct_t' });
	});
	it('400s when there is no billing account', async () => {
		getConnectedCustomerId.mockResolvedValue(null);
		expect((await portal.POST(ctx('POST', {}))).status).toBe(400);
	});
	it('opens the team portal for the org owner only', async () => {
		const ok = await portal.POST(ctx('POST', { type: 'org', orgId: 'o1' }));
		expect(ok.status).toBe(200);
		expect(stripe.billingPortal.sessions.create).toHaveBeenCalledWith({ customer: 'cus_org', return_url: 'https://omniplot.app/settings?tab=team' }, expect.anything());
		verifyIdToken.mockResolvedValue('m1');
		expect((await portal.POST(ctx('POST', { type: 'org', orgId: 'o1' }))).status).toBe(403);
		verifyIdToken.mockResolvedValue('stranger');
		expect((await portal.POST(ctx('POST', { type: 'org', orgId: 'o1' }))).status).toBe(403);
	});
	it('maps Stripe and unexpected errors', async () => {
		stripe.billingPortal.sessions.create.mockImplementationOnce(async () => { throw stripeErr(400, 'bad'); });
		expect((await portal.POST(ctx('POST', {}))).status).toBe(400);
		stripe.billingPortal.sessions.create.mockImplementationOnce(async () => { throw new Error('x'); });
		expect((await portal.POST(ctx('POST', {}))).status).toBe(500);
	});
});

describe('/api/billing/payment-methods', () => {
	it('GET requires sign-in and returns an empty list without a customer', async () => {
		signedOut();
		expect((await methods.GET(ctx('GET'))).status).toBe(401);
		verifyIdToken.mockResolvedValue('u1'); getConnectedCustomerId.mockResolvedValue(null);
		expect(await (await methods.GET(ctx('GET'))).json()).toEqual({ methods: [], defaultMethodId: null });
	});
	it('GET lists cards and flags the default', async () => {
		stripe.paymentMethods.list.mockResolvedValue({ data: [
			{ id: 'pm_1', card: { brand: 'visa', last4: '4242', exp_month: 1, exp_year: 2030 } },
			{ id: 'pm_2', card: undefined },
		] });
		stripe.customers.retrieve.mockResolvedValue({ invoice_settings: { default_payment_method: 'pm_1' } });
		const body = await (await methods.GET(ctx('GET'))).json();
		expect(body.defaultMethodId).toBe('pm_1');
		expect(body.methods).toEqual([
			{ id: 'pm_1', brand: 'visa', last4: '4242', expMonth: 1, expYear: 2030, isDefault: true },
			{ id: 'pm_2', brand: 'card', last4: '••••', expMonth: 0, expYear: 0, isDefault: false },
		]);
	});
	it('GET treats a deleted customer as having no default, and maps errors', async () => {
		stripe.paymentMethods.list.mockResolvedValue({ data: [] });
		stripe.customers.retrieve.mockResolvedValue({ deleted: true });
		expect((await (await methods.GET(ctx('GET'))).json()).defaultMethodId).toBeNull();
		stripe.paymentMethods.list.mockRejectedValue(stripeErr(500, 'x'));
		expect((await methods.GET(ctx('GET'))).status).toBe(500);
		stripe.paymentMethods.list.mockRejectedValue(new Error('x'));
		expect((await (await methods.GET(ctx('GET'))).json()).error).toBe('Could not load payment methods.');
	});
	it('PATCH sets the default card, validating input and customer', async () => {
		expect((await methods.PATCH(ctx('PATCH', {}))).status).toBe(400);
		getConnectedCustomerId.mockResolvedValue(null);
		expect((await methods.PATCH(ctx('PATCH', { methodId: 'pm_1' }))).status).toBe(404);
		getConnectedCustomerId.mockResolvedValue('cus_1');
		expect((await methods.PATCH(ctx('PATCH', { methodId: 'pm_1' }))).status).toBe(200);
		expect(stripe.customers.update).toHaveBeenCalledWith('cus_1', { invoice_settings: { default_payment_method: 'pm_1' } }, { stripeAccount: 'acct_t' });
		signedOut();
		expect((await methods.PATCH(ctx('PATCH', { methodId: 'pm_1' }))).status).toBe(401);
	});
	it('DELETE only removes a card that belongs to this customer', async () => {
		stripe.paymentMethods.retrieve.mockResolvedValue({ id: 'pm_x', customer: 'cus_SOMEONE_ELSE' });
		expect((await methods.DELETE(ctx('DELETE', { methodId: 'pm_x' }))).status).toBe(404);
		expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
		stripe.paymentMethods.retrieve.mockResolvedValue({ id: 'pm_x', customer: { id: 'cus_1' } });
		expect((await methods.DELETE(ctx('DELETE', { methodId: 'pm_x' }))).status).toBe(200);
		expect(stripe.paymentMethods.detach).toHaveBeenCalledWith('pm_x', {}, { stripeAccount: 'acct_t' });
		expect((await methods.DELETE(ctx('DELETE', {}))).status).toBe(400);
		stripe.paymentMethods.retrieve.mockRejectedValue(new Error('x'));
		expect((await methods.DELETE(ctx('DELETE', { methodId: 'pm' }))).status).toBe(500);
	});
});

describe('GET /api/billing/invoices', () => {
	it('requires sign-in and handles no customer', async () => {
		signedOut();
		expect((await invoices.GET(ctx('GET'))).status).toBe(401);
		verifyIdToken.mockResolvedValue('u1'); getConnectedCustomerId.mockResolvedValue(null);
		expect(await (await invoices.GET(ctx('GET'))).json()).toEqual({ invoices: [] });
	});
	it('maps invoices to dollars, ms timestamps and fallbacks', async () => {
		stripe.invoices.list.mockResolvedValue({ data: [
			{ id: 'in_1', number: 'A-001', amount_paid: 2900, currency: 'usd', status: 'paid', created: 1000, invoice_pdf: 'https://pdf', description: 'Pro' },
			{ id: 'in_2', number: null, amount_paid: 0, currency: 'usd', status: null, created: 2000, invoice_pdf: null },
		] });
		const { invoices: list } = await (await invoices.GET(ctx('GET'))).json();
		expect(list[0]).toEqual({ id: 'in_1', number: 'A-001', amount: 29, currency: 'USD', status: 'paid', date: 1_000_000, pdfUrl: 'https://pdf', description: 'Pro' });
		expect(list[1]).toMatchObject({ number: 'in_2', status: 'unknown', pdfUrl: null, description: null });
	});
	it('maps errors', async () => {
		stripe.invoices.list.mockRejectedValue(stripeErr(429, 'slow down'));
		expect((await invoices.GET(ctx('GET'))).status).toBe(429);
		stripe.invoices.list.mockRejectedValue(new Error('x'));
		expect((await invoices.GET(ctx('GET'))).status).toBe(500);
	});
});

describe('card setup', () => {
	it('setup-intent: signed-in, rate-limited, creates an off-session card intent', async () => {
		signedOut();
		expect((await setupIntent.POST(ctx('POST'))).status).toBe(401);
		verifyIdToken.mockResolvedValue('u1');
		checkRateLimit.mockResolvedValue({ allowed: false, remaining: 0, retryAfterSeconds: 30 });
		const limited = await setupIntent.POST(ctx('POST'));
		expect(limited.status).toBe(429);
		expect(limited.headers.get('Retry-After')).toBe('30');
		checkRateLimit.mockResolvedValue({ allowed: true, remaining: 5, retryAfterSeconds: 0 });
		stripe.setupIntents.create.mockResolvedValue({ client_secret: 'seti_secret' });
		const ok = await setupIntent.POST(ctx('POST'));
		expect(await ok.json()).toEqual({ clientSecret: 'seti_secret', stripeAccount: 'acct_t' });
		expect(getConnectedCustomerId).toHaveBeenCalledWith('u1', { create: true });
		expect(stripe.setupIntents.create).toHaveBeenCalledWith({ customer: 'cus_1', payment_method_types: ['card'], usage: 'off_session' }, expect.anything());
		stripe.setupIntents.create.mockRejectedValue(stripeErr(400, 'bad'));
		expect((await setupIntent.POST(ctx('POST'))).status).toBe(400);
	});
	it('setup: starts a hosted card-collection session returning to billing', async () => {
		signedOut();
		expect((await setup.POST(ctx('POST'))).status).toBe(401);
		verifyIdToken.mockResolvedValue('u1');
		stripe.checkout.sessions.create.mockResolvedValue({ url: 'https://checkout' });
		expect(await (await setup.POST(ctx('POST'))).json()).toEqual({ url: 'https://checkout' });
		expect(stripe.checkout.sessions.create.mock.calls[0][0]).toMatchObject({ mode: 'setup', customer: 'cus_1', success_url: 'https://omniplot.app/settings?tab=billing&setup=success' });
		stripe.checkout.sessions.create.mockRejectedValue(new Error('x'));
		expect((await setup.POST(ctx('POST'))).status).toBe(500);
	});
});

describe('PATCH /api/billing/email', () => {
	it('requires sign-in and a valid address', async () => {
		signedOut();
		expect((await billingEmail.PATCH(ctx('PATCH', { email: 'a@b.co' }))).status).toBe(401);
		verifyIdToken.mockResolvedValue('u1');
		for (const bad of ['', 'nope', 'a@b', 'a b@c.com', 5]) expect((await billingEmail.PATCH(ctx('PATCH', { email: bad }))).status).toBe(400);
		expect(db.read('users/u1')!.billingEmail).toBeUndefined();
	});
	it('saves the billing email and mirrors it onto the Stripe customer', async () => {
		expect((await billingEmail.PATCH(ctx('PATCH', { email: 'bill@x.com' }))).status).toBe(200);
		expect(db.read('users/u1')!.billingEmail).toBe('bill@x.com');
		expect(stripe.customers.update).toHaveBeenCalledWith('cus_1', { email: 'bill@x.com' }, { stripeAccount: 'acct_t' });
	});
	it('still saves when there is no Stripe customer yet', async () => {
		getConnectedCustomerId.mockResolvedValue(null);
		expect((await billingEmail.PATCH(ctx('PATCH', { email: 'bill@x.com' }))).status).toBe(200);
		expect(stripe.customers.update).not.toHaveBeenCalled();
	});
	it('maps errors', async () => {
		stripe.customers.update.mockRejectedValue(stripeErr(400, 'bad email'));
		expect((await billingEmail.PATCH(ctx('PATCH', { email: 'a@b.co' }))).status).toBe(400);
		stripe.customers.update.mockRejectedValue(new Error('x'));
		expect((await (await billingEmail.PATCH(ctx('PATCH', { email: 'a@b.co' }))).json()).error).toBe('Could not update billing email.');
	});
});

describe('/api/billing/credit', () => {
	it('GET returns free months and notices, or just notices on request', async () => {
		credits.getPendingFreeMonths.mockResolvedValue(['1 month on us']);
		credits.getCreditNotices.mockResolvedValue([{ id: 'c1' }]);
		expect(await (await credit.GET(ctx('GET'))).json()).toEqual({ freeMonths: ['1 month on us'], notices: [{ id: 'c1' }] });
		expect(await (await credit.GET(ctx('GET', undefined, 'https://omniplot.app/api/x?notices=1'))).json()).toEqual({ notices: [{ id: 'c1' }] });
	});
	it('GET degrades to empty on failure and requires sign-in', async () => {
		credits.getPendingFreeMonths.mockRejectedValue(new Error('x'));
		expect(await (await credit.GET(ctx('GET'))).json()).toEqual({ freeMonths: [], notices: [] });
		signedOut();
		expect((await credit.GET(ctx('GET'))).status).toBe(401);
	});
	it('POST dismisses a notice and validates input', async () => {
		expect((await credit.POST(ctx('POST', { action: 'dismiss', id: 'c1' }))).status).toBe(200);
		expect(credits.dismissCreditNotice).toHaveBeenCalledWith('u1', 'c1');
		expect((await credit.POST(ctx('POST', { action: 'other', id: 'c1' }))).status).toBe(400);
		expect((await credit.POST(ctx('POST', { action: 'dismiss' }))).status).toBe(400);
		signedOut();
		expect((await credit.POST(ctx('POST', { action: 'dismiss', id: 'c1' }))).status).toBe(401);
	});
});
