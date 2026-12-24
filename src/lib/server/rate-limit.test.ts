import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createFakeDb, type FakeDb } from '../../test/firestore-fake';

let db: FakeDb;
vi.mock('$lib/server/firebase-admin', async () => (await import('../../test/firestore-fake')).adminModule(() => db));

import { checkRateLimit, rateLimitedResponse } from './rate-limit';

describe('checkRateLimit', () => {
	beforeEach(() => { db = createFakeDb(); vi.useFakeTimers(); vi.setSystemTime(new Date('2026-01-01T00:00:10Z')); });
	afterEach(() => vi.useRealTimers());

	it('allows up to max requests in a window, then blocks', async () => {
		const opts = { max: 2, windowSeconds: 60 };
		expect(await checkRateLimit('k', opts)).toMatchObject({ allowed: true, remaining: 1 });
		expect(await checkRateLimit('k', opts)).toMatchObject({ allowed: true, remaining: 0 });
		expect(await checkRateLimit('k', opts)).toMatchObject({ allowed: false, remaining: 0 });
	});

	it('reports seconds until the window resets', async () => {
		const r = await checkRateLimit('k', { max: 1, windowSeconds: 60 });
		expect(r.retryAfterSeconds).toBe(50);
	});

	it('tracks keys independently and starts a fresh window later', async () => {
		const opts = { max: 1, windowSeconds: 60 };
		await checkRateLimit('a', opts);
		expect((await checkRateLimit('b', opts)).allowed).toBe(true);
		expect((await checkRateLimit('a', opts)).allowed).toBe(false);
		vi.setSystemTime(new Date('2026-01-01T00:01:10Z'));
		expect((await checkRateLimit('a', opts)).allowed).toBe(true);
	});

	it('sets a TTL two windows past the window start', async () => {
		await checkRateLimit('k', { max: 5, windowSeconds: 60 });
		const doc = db.read([...db.store.keys()][0])!;
		expect(doc.expiresAt.getTime() - doc.windowStart).toBe(120_000);
	});
});

describe('rateLimitedResponse', () => {
	it('is a 429 with Retry-After', async () => {
		const res = rateLimitedResponse({ allowed: false, remaining: 0, retryAfterSeconds: 42 });
		expect(res.status).toBe(429);
		expect(res.headers.get('Retry-After')).toBe('42');
		expect(await res.json()).toMatchObject({ error: expect.stringContaining('Too many') });
	});
});
