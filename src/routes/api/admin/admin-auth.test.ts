// Security net for the whole /api/admin tree: EVERY handler must refuse callers
// who are not signed in, and callers who are signed in but not admins. New admin
// routes are picked up automatically by the glob below.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeDb, jsonRequest, type FakeDb } from '../../../test/firestore-fake';

let db: FakeDb;
const verifyIdToken = vi.hoisted(() => vi.fn());

// Any Stripe / env / third-party call a route makes before (wrongly) passing the
// auth check would hit these — a deep proxy keeps module loading from failing
// while still making accidental use of them visible.
const deep: any = vi.hoisted(() => {
	const make = (): any => new Proxy(function () {}, {
		get: (_t, p) => (p === 'then' ? undefined : make()),
		apply: () => Promise.resolve(make()),
	});
	return make;
});

vi.mock('$env/static/private', () => ({ CRON_SECRET: 'cron', FIREBASE_SERVICE_ACCOUNT_JSON: '{}', RESEND_API_KEY: '', STRIPE_CONNECTED_ACCOUNT_ID: 'acct_t', STRIPE_SECRET_KEY: 'sk_test', STRIPE_WEBHOOK_SECRET: 'whsec_t' }));
vi.mock('$lib/server/stripe', () => ({ stripe: deep(), connectedAccount: { stripeAccount: 'acct_t' } }));
vi.mock('firebase-admin/firestore', async () => (await import('../../../test/firestore-fake')).firestoreModule);
vi.mock('$lib/server/firebase-admin', async () => (await import('../../../test/firestore-fake')).adminModule(() => db, { verifyIdToken }));

const modules = import.meta.glob('./**/+server.ts', { eager: true }) as Record<string, Record<string, unknown>>;
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

const cases = Object.entries(modules).flatMap(([file, mod]) =>
	METHODS.filter((m) => typeof mod[m] === 'function').map((m) => ({ file: file.replace('./', 'api/admin/').replace('/+server.ts', ''), method: m, handler: mod[m] as (e: unknown) => Promise<Response> })));

// Fill dynamic params with a placeholder so handlers that read params don't crash.
const event = (method: string, headers: Record<string, string>) => {
	const url = new URL('http://localhost/api/admin/x?limit=1');
	const request = new Request(url, { method, headers: { 'content-type': 'application/json', ...headers }, body: method === 'GET' ? undefined : '{}' });
	return { request, url, params: new Proxy({}, { get: () => 'x' }), locals: {}, fetch: globalThis.fetch };
};

beforeEach(() => {
	db = createFakeDb({ 'users/admin': { tier: 'admin' }, 'users/plain': { tier: 'pro' }, 'users/free': { tier: 'free' } });
	verifyIdToken.mockReset();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('admin routes', () => {
	it('are discovered', () => {
		expect(cases.length).toBeGreaterThan(40);
	});

	describe.each(cases)('$method $file', ({ method, handler }) => {
		it('rejects an anonymous caller', async () => {
			verifyIdToken.mockResolvedValue(null);
			const res = await handler(event(method, {}));
			expect([401, 403]).toContain(res.status);
		});
		it('rejects a signed-in non-admin', async () => {
			verifyIdToken.mockResolvedValue('plain');
			const res = await handler(event(method, { authorization: 'Bearer t' }));
			expect([401, 403]).toContain(res.status);
		});
		it('rejects a signed-in user with no profile', async () => {
			verifyIdToken.mockResolvedValue('ghost');
			const res = await handler(event(method, { authorization: 'Bearer t' }));
			expect([401, 403]).toContain(res.status);
		});
	});
});
