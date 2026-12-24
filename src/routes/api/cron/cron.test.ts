import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeDb, type FakeDb } from '../../../test/firestore-fake';

let db: FakeDb;
const checkBillingHealth = vi.hoisted(() => vi.fn());
const logServerError = vi.hoisted(() => vi.fn());
vi.mock('$env/static/private', () => ({ CRON_SECRET: 'sekret', FIREBASE_SERVICE_ACCOUNT_JSON: '{}', RESEND_API_KEY: '', STRIPE_CONNECTED_ACCOUNT_ID: 'acct_t', STRIPE_SECRET_KEY: 'sk_test', STRIPE_WEBHOOK_SECRET: 'w' }));
vi.mock('firebase-admin/firestore', async () => (await import('../../../test/firestore-fake')).firestoreModule);
vi.mock('$lib/server/firebase-admin', async () => (await import('../../../test/firestore-fake')).adminModule(() => db));
vi.mock('$lib/server/stripe', () => ({ stripe: {}, connectedAccount: { stripeAccount: 'acct_t' } }));
vi.mock('$lib/server/billing-health', () => ({ checkBillingHealth }));
vi.mock('$lib/server/log-error', () => ({ logServerError }));

import * as health from './billing-health/+server';
import * as report from './monthly-report/+server';
import * as sweep from './support-sweep/+server';

const ev = (auth?: string) => ({ request: new Request('http://x/cron', { headers: auth ? { authorization: auth } : {} }), url: new URL('http://x/cron') }) as never;

beforeEach(() => {
	db = createFakeDb();
	checkBillingHealth.mockReset();
	logServerError.mockReset().mockResolvedValue(undefined);
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe.each([['billing-health', health], ['monthly-report', report], ['support-sweep', sweep]] as const)('cron %s auth', (_n, mod) => {
	const run = (e: unknown) => (mod as any).GET(e);
	it('rejects missing and wrong secrets', async () => {
		expect((await run(ev())).status).toBe(401);
		expect((await run(ev('Bearer nope'))).status).toBe(401);
		expect((await run(ev('sekret'))).status).toBe(401);
	});
});

describe('cron billing-health', () => {
	it('reports healthy when every check passes, without logging', async () => {
		checkBillingHealth.mockResolvedValue([{ name: 'a', ok: true, detail: '' }]);
		const body = await (await health.GET(ev('Bearer sekret'))).json();
		expect(body).toMatchObject({ ok: true, failed: 0 });
		expect(logServerError).not.toHaveBeenCalled();
	});
	it('logs one error per failed check', async () => {
		checkBillingHealth.mockResolvedValue([{ name: 'a', ok: false, detail: 'bad' }, { name: 'b', ok: true, detail: '' }, { name: 'c', ok: false, detail: 'worse' }]);
		const body = await (await health.GET(ev('Bearer sekret'))).json();
		expect(body).toMatchObject({ ok: false, failed: 2 });
		expect(logServerError).toHaveBeenCalledTimes(2);
		expect(logServerError.mock.calls[0][1]).toMatchObject({ route: 'cron:billing-health:a', severity: 'error' });
	});
});
