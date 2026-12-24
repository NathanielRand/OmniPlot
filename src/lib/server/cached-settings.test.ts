import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createFakeDb, type FakeDb } from '../../test/firestore-fake';

let db: FakeDb;
vi.mock('$lib/server/firebase-admin', async () => (await import('../../test/firestore-fake')).adminModule(() => db));

import { getPlanSettings, invalidatePlanSettings } from './plans';
import { getPlatformFlags, invalidatePlatformFlags } from './platform';
import { STAFF_EMAIL } from './staff';

describe('server settings caches', () => {
	beforeEach(() => { db = createFakeDb(); invalidatePlanSettings(); invalidatePlatformFlags(); vi.useFakeTimers(); vi.setSystemTime(new Date('2026-01-01T00:00:00Z')); });
	afterEach(() => vi.useRealTimers());

	it('serves plan settings from cache within the TTL, then refetches', async () => {
		const spy = vi.spyOn(db, 'doc');
		await getPlanSettings(); await getPlanSettings();
		expect(spy).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(61_000);
		await getPlanSettings();
		expect(spy).toHaveBeenCalledTimes(2);
	});

	it('invalidating plan settings forces a refetch', async () => {
		const spy = vi.spyOn(db, 'doc');
		await getPlanSettings();
		invalidatePlanSettings();
		await getPlanSettings();
		expect(spy).toHaveBeenCalledTimes(2);
	});

	it('serves platform flags from cache, then refetches after 30s or invalidation', async () => {
		const spy = vi.spyOn(db, 'doc');
		await getPlatformFlags(); await getPlatformFlags();
		expect(spy).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(31_000);
		await getPlatformFlags();
		expect(spy).toHaveBeenCalledTimes(2);
		invalidatePlatformFlags();
		await getPlatformFlags();
		expect(spy).toHaveBeenCalledTimes(3);
	});

	it('exposes the staff inbox address', () => {
		expect(STAFF_EMAIL).toMatch(/@omniplot\.app$/);
	});
});
