import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeDb, type FakeDb } from '../../test/firestore-fake';

let db: FakeDb;
const env = vi.hoisted(() => ({ STRIPE_CONNECTED_ACCOUNT_ID: 'acct_ABC123', STRIPE_SECRET_KEY: 'sk_live_x', STRIPE_WEBHOOK_SECRET: 'whsec_x' }));
const tierFromSubscription = vi.hoisted(() => vi.fn());
const stripe = vi.hoisted(() => ({
	accounts: { retrieve: vi.fn() },
	prices: { retrieve: vi.fn() },
	checkout: { sessions: { list: vi.fn() } },
	webhookEndpoints: { list: vi.fn() },
	events: { list: vi.fn() },
	subscriptions: { list: vi.fn() },
}));
vi.mock('$env/static/private', () => env);
vi.mock('$lib/server/firebase-admin', async () => (await import('../../test/firestore-fake')).adminModule(() => db));
vi.mock('$lib/server/stripe', () => ({ stripe, connectedAccount: { stripeAccount: 'acct_ABC123' } }));
vi.mock('$lib/server/stripe-ledger', () => ({ PAID_TIERS: ['lite', 'pro'], SHOP_PLANS: ['starter', 'team', 'studio'], tierFromSubscription }));

import { checkBillingHealth } from './billing-health';

const iter = (items: unknown[]) => ({ async *[Symbol.asyncIterator]() { for (const i of items) yield i; } });
const NOTICE = ['customer.subscription.updated', 'customer.subscription.deleted', 'customer.subscription.trial_will_end', 'invoice.upcoming', 'invoice.paid', 'invoice.payment_failed', 'invoice.payment_action_required', 'charge.refunded'];
const ENDPOINT = { id: 'we_1', url: 'https://omniplot.app/webhook/stripe', status: 'enabled', enabled_events: NOTICE };

// Default amounts mirror billing-health's DEFAULT_AMOUNTS
const AMOUNTS: Record<string, [number, number]> = { lite: [29, 24], pro: [79, 66], starter: [149, 124], team: [299, 249], studio: [499, 416] };
const settings = () => {
	const mk = (ids: string[]) => Object.fromEntries(ids.map((k) => [k, { stripePriceId: `price_${k}_m`, stripeYearlyPriceId: `price_${k}_y` }]));
	return { plans: mk(['lite', 'pro']), shopPlans: mk(['starter', 'team', 'studio']) };
};

const byName = async () => Object.fromEntries((await checkBillingHealth()).map((c) => [c.name, c]));

beforeEach(() => {
	Object.assign(env, { STRIPE_CONNECTED_ACCOUNT_ID: 'acct_ABC123', STRIPE_SECRET_KEY: 'sk_live_x', STRIPE_WEBHOOK_SECRET: 'whsec_x' });
	db = createFakeDb({ 'settings/platform': settings() });
	tierFromSubscription.mockReset().mockResolvedValue('pro');
	stripe.accounts.retrieve.mockReset().mockResolvedValue({ id: 'acct_ABC123', charges_enabled: true });
	stripe.prices.retrieve.mockReset().mockImplementation(async (id: string) => {
		const [, k, p] = id.split('_');
		const [m, y] = AMOUNTS[k];
		return { active: true, recurring: { interval: p === 'm' ? 'month' : 'year' }, unit_amount: (p === 'm' ? m : y * 12) * 100 };
	});
	stripe.checkout.sessions.list.mockReset().mockResolvedValue({ data: [] });
	stripe.webhookEndpoints.list.mockReset().mockReturnValue(iter([ENDPOINT]));
	stripe.events.list.mockReset().mockResolvedValue({ data: [] });
	stripe.subscriptions.list.mockReset().mockReturnValue(iter([]));
});

describe('checkBillingHealth', () => {
	it('is fully green on a healthy setup', async () => {
		const checks = await checkBillingHealth();
		expect(checks.filter((c) => !c.ok)).toEqual([]);
		expect(checks.length).toBeGreaterThan(15);
	});

	describe('environment', () => {
		it('flags a missing connected account ID (the Sep 2026 misrouting cause)', async () => {
			env.STRIPE_CONNECTED_ACCOUNT_ID = '';
			const c = (await byName())['env: connected account ID'];
			expect(c.ok).toBe(false);
			expect(c.detail).toMatch(/platform account/);
		});
		it('flags a malformed connected account ID, and shows only a prefix of a valid one', async () => {
			env.STRIPE_CONNECTED_ACCOUNT_ID = 'cus_nope';
			expect((await byName())['env: connected account ID'].ok).toBe(false);
			env.STRIPE_CONNECTED_ACCOUNT_ID = 'acct_ABC123';
			expect((await byName())['env: connected account ID'].detail).toBe('set (acct_ABC1…)');
		});
		it('requires a whsec_ webhook secret and reports key mode without failing', async () => {
			env.STRIPE_WEBHOOK_SECRET = 'bad';
			env.STRIPE_SECRET_KEY = 'sk_test_x';
			const r = await byName();
			expect(r['env: webhook secret'].ok).toBe(false);
			expect(r['env: secret key mode']).toMatchObject({ ok: true, detail: 'TEST mode key' });
		});
	});

	it('flags a connected account that cannot take charges', async () => {
		stripe.accounts.retrieve.mockResolvedValue({ id: 'acct_ABC123', charges_enabled: false });
		expect((await byName())['connected account']).toMatchObject({ ok: false, detail: expect.stringContaining('DISABLED') });
	});

	it('turns a thrown Stripe error into a failed check instead of crashing', async () => {
		stripe.accounts.retrieve.mockRejectedValue(new Error('No such account'));
		expect((await byName())['connected account']).toMatchObject({ ok: false, detail: 'No such account' });
	});

	describe('prices', () => {
		it('fails when a cached price ID is missing', async () => {
			db = createFakeDb({ 'settings/platform': { plans: { lite: {} } } });
			expect((await byName())['price: lite monthly']).toMatchObject({ ok: false, detail: expect.stringContaining('no cached price ID') });
		});
		it('fails when the Stripe price is inactive, the wrong interval or the wrong amount', async () => {
			stripe.prices.retrieve.mockImplementation(async (id: string) =>
				id === 'price_pro_m' ? { active: false, recurring: { interval: 'month' }, unit_amount: 7900 }
				: id === 'price_lite_m' ? { active: true, recurring: { interval: 'year' }, unit_amount: 2900 }
				: id === 'price_team_m' ? { active: true, recurring: { interval: 'month' }, unit_amount: 100 }
				: { active: true, recurring: { interval: id.endsWith('_y') ? 'year' : 'month' }, unit_amount: (AMOUNTS[id.split('_')[1]][id.endsWith('_y') ? 1 : 0]) * (id.endsWith('_y') ? 12 : 1) * 100 });
			const r = await byName();
			expect(r['price: pro monthly'].ok).toBe(false);
			expect(r['price: lite monthly'].ok).toBe(false);
			expect(r['price: team monthly'].detail).toContain('want $299');
			expect(r['price: starter monthly'].ok).toBe(true);
		});
		it('honours admin-set custom prices over defaults', async () => {
			db = createFakeDb({ 'settings/platform': { plans: { pro: { stripePriceId: 'price_pro_m', price: 99 } } } });
			stripe.prices.retrieve.mockResolvedValue({ active: true, recurring: { interval: 'month' }, unit_amount: 9900 });
			expect((await byName())['price: pro monthly'].ok).toBe(true);
		});
		it('verifies prices against the connected account', async () => {
			await checkBillingHealth();
			expect(stripe.prices.retrieve).toHaveBeenCalledWith(expect.any(String), {}, { stripeAccount: 'acct_ABC123' });
		});
	});

	describe('platform-account checkouts', () => {
		it('fails when OmniPlot checkouts landed on the platform account', async () => {
			stripe.checkout.sessions.list.mockResolvedValue({ data: [{ metadata: { uid: 'u1' } }, { metadata: {} }] });
			expect((await byName())['no platform-account checkouts']).toMatchObject({ ok: false, detail: expect.stringContaining('1 OmniPlot checkout') });
		});
		it('ignores sessions that are not ours', async () => {
			stripe.checkout.sessions.list.mockResolvedValue({ data: [{ metadata: {} }, {}] });
			expect((await byName())['no platform-account checkouts'].ok).toBe(true);
		});
	});

	describe('webhook', () => {
		it('fails when there is no endpoint for our URL', async () => {
			stripe.webhookEndpoints.list.mockReturnValue(iter([{ ...ENDPOINT, url: 'https://other.app/hook' }]));
			expect((await byName())['webhook delivery']).toMatchObject({ ok: false, detail: expect.stringContaining('No webhook endpoint') });
		});
		it('fails when the endpoint is disabled', async () => {
			stripe.webhookEndpoints.list.mockReturnValue(iter([{ ...ENDPOINT, status: 'disabled' }]));
			expect((await byName())['webhook delivery'].detail).toContain('disabled');
		});
		it('lists missing billing events, and accepts a wildcard subscription', async () => {
			stripe.webhookEndpoints.list.mockReturnValue(iter([{ ...ENDPOINT, enabled_events: ['invoice.paid'] }]));
			const r = await byName();
			expect(r['billing notice events subscribed'].ok).toBe(false);
			expect(r['billing notice events subscribed'].detail).toContain('invoice.payment_failed');
			stripe.webhookEndpoints.list.mockReturnValue(iter([{ ...ENDPOINT, enabled_events: ['*'] }]));
			expect((await byName())['billing notice events subscribed'].ok).toBe(true);
		});
		it('fails when old events were never received by us, and passes when receipts exist', async () => {
			stripe.events.list.mockResolvedValue({ data: [{ id: 'evt_1', type: 'invoice.paid', pending_webhooks: 1 }, { id: 'evt_2', type: 'invoice.paid', pending_webhooks: 1 }, { id: 'evt_3', type: 'ping', pending_webhooks: 1 }] });
			db.store.set('webhookReceipts/evt_2', {});
			const bad = (await byName())['webhook delivery'];
			expect(bad.ok).toBe(false);
			expect(bad.detail).toContain('1 event(s)');
			expect(bad.detail).toContain('evt_1');
			db.store.set('webhookReceipts/evt_1', {});
			const good = (await byName())['webhook delivery'];
			expect(good.ok).toBe(true);
		});
	});

	describe('subscriptions in sync', () => {
		const sub = (over: Record<string, unknown>) => ({ id: 'sub_1', status: 'active', metadata: { uid: 'u1' }, ...over });
		const user = (over: Record<string, unknown> = {}) => ({ tier: 'pro', subscription: { stripeSubscriptionId: 'sub_1' }, ...over });
		const run = async () => (await byName())['subscriptions in sync'];

		it('passes when Stripe and Firestore agree', async () => {
			db.store.set('users/u1', user());
			stripe.subscriptions.list.mockReturnValue(iter([sub({})]));
			expect(await run()).toMatchObject({ ok: true, detail: '1 subscriber(s) match' });
		});
		it('flags a wrong tier and a wrong stored subscription id', async () => {
			db.store.set('users/u1', user({ tier: 'free', subscription: { stripeSubscriptionId: 'sub_old' } }));
			stripe.subscriptions.list.mockReturnValue(iter([sub({})]));
			const c = await run();
			expect(c.ok).toBe(false);
			expect(c.detail).toContain('tier "free" but paying for "pro"');
			expect(c.detail).toContain('stored sub sub_old');
		});
		it('never flags an admin account, and treats a paused sub as free', async () => {
			db.store.set('users/u1', user({ tier: 'admin' }));
			stripe.subscriptions.list.mockReturnValue(iter([sub({ pause_collection: { behavior: 'void' } })]));
			expect((await run()).ok).toBe(true);
			db.store.set('users/u1', user({ tier: 'free' }));
			stripe.subscriptions.list.mockReturnValue(iter([sub({ pause_collection: { behavior: 'void' } })]));
			expect((await run()).ok).toBe(true);
		});
		it('detects a double-billed user', async () => {
			db.store.set('users/u1', user());
			stripe.subscriptions.list.mockReturnValue(iter([sub({}), sub({ id: 'sub_2' })]));
			expect((await run()).detail).toContain('double-billed');
		});
		it('ignores ended and uid-less subscriptions', async () => {
			stripe.subscriptions.list.mockReturnValue(iter([sub({ status: 'canceled' }), sub({ metadata: {} })]));
			expect(await run()).toMatchObject({ ok: true, detail: '0 subscriber(s) match' });
		});
		it('compares team subscriptions with the org status', async () => {
			db.store.set('orgs/o1', { subscriptionStatus: 'active' });
			stripe.subscriptions.list.mockReturnValue(iter([sub({ metadata: { uid: 'u1', type: 'org', orgId: 'o1' } })]));
			expect((await run()).ok).toBe(true);
			db.store.set('orgs/o1', { subscriptionStatus: 'canceled' });
			stripe.subscriptions.list.mockReturnValue(iter([sub({ metadata: { uid: 'u1', type: 'org', orgId: 'o1' } })]));
			expect((await run()).detail).toContain('org o1');
		});
		it('flags paid tiers that have no live subscription, except comped ones', async () => {
			db.store.set('users/ghost', { tier: 'pro' });
			db.store.set('users/comped', { tier: 'pro', compedTier: 'pro' });
			const c = await run();
			expect(c.ok).toBe(false);
			expect(c.detail).toContain('user ghost');
			expect(c.detail).not.toContain('comped');
		});
		it('caps the detail at 10 problems', async () => {
			for (let i = 0; i < 15; i++) db.store.set(`users/g${i}`, { tier: 'lite' });
			expect((await run()).detail.split(' | ')).toHaveLength(10);
		});
	});
});
