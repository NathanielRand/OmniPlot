import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createFakeDb, Timestamp, type FakeDb } from '../../test/firestore-fake';

let db: FakeDb;
vi.mock('firebase-admin/firestore', async () => (await import('../../test/firestore-fake')).firestoreModule);
vi.mock('$lib/server/firebase-admin', async () => (await import('../../test/firestore-fake')).adminModule(() => db));
vi.mock('$lib/server/plans', async () => {
	const { mergePlanSettings } = await import('$lib/plans');
	return { getPlanSettings: async () => mergePlanSettings({ plans: { free: { cutsPerMonth: 2, cutsPerDay: null }, lite: { cutsPerMonth: null, cutsPerDay: 1 } } }) };
});

import { parseCutInput, startCut, finishCut, recordCut, CutError } from './cuts';

const NOW = new Date('2027-03-15T12:00:00Z');
const input = (over: Record<string, unknown> = {}) => parseCutInput({ source: 'plotter', name: 'Hood', subject: '2024 Tesla', itemCount: 3, vehicleIds: ['v1'], patternIds: ['p1', 'p2'], ...over });

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); db = createFakeDb({ 'users/u1': { tier: 'free', usage: {} } }); });
afterEach(() => vi.useRealTimers());

describe('parseCutInput', () => {
	it('requires at least one pattern', () => {
		expect(() => parseCutInput({ itemCount: 0 })).toThrow(CutError);
		expect(() => parseCutInput(null)).toThrow(/at least one pattern/);
	});
	it('applies defaults and trims garbage', () => {
		const i = parseCutInput({ itemCount: 2.6 });
		expect(i).toMatchObject({ source: 'plotter', name: 'Cut job', itemCount: 3, vehicleIds: [], patternIds: [] });
		expect(i.plotter.connection).toBe('unknown');
	});
	it('downloads and exports default to a download connection', () => {
		expect(parseCutInput({ itemCount: 1, source: 'download' }).plotter.connection).toBe('download');
		expect(parseCutInput({ itemCount: 1, source: 'bogus' }).source).toBe('plotter');
	});
	it('accepts only known connections', () => {
		expect(parseCutInput({ itemCount: 1, plotter: { connection: 'cut-agent' } }).plotter.connection).toBe('cut-agent');
		expect(parseCutInput({ itemCount: 1, plotter: { connection: 'evil' } }).plotter.connection).toBe('unknown');
	});
	it('clamps numbers, dedupes and bounds ids and strings', () => {
		const i = parseCutInput({
			itemCount: 999999, name: 'x'.repeat(500), subject: 's'.repeat(500),
			patternIds: ['a', 'a', '', 5, 'b', 'c'.repeat(200)], vehicleIds: Array.from({ length: 80 }, (_, n) => `v${n}`),
			plotter: { cuttingSpeed: 'NaN', bladeForce: 5, passes: 500 },
			sheet: { widthInches: 99999 }, metrics: { materialEfficiency: 7, estimatedCutSeconds: -4, sheetArea: 'x', usedArea: 2 },
		});
		expect(i.itemCount).toBe(10_000);
		expect(i.name).toHaveLength(120);
		expect(i.subject).toHaveLength(200);
		expect(i.patternIds).toEqual(['a', 'b']);
		expect(i.vehicleIds).toHaveLength(50);
		expect(i.plotter).toMatchObject({ cuttingSpeed: null, bladeForce: 5, passes: 20 });
		expect(i.sheet.widthInches).toBe(1000);
		expect(i.metrics).toEqual({ materialEfficiency: 1, estimatedCutSeconds: 0, sheetArea: 0, usedArea: 2 });
	});
});

describe('startCut', () => {
	it('creates a cutting job without counting it against the allowance yet', async () => {
		const { jobId } = await startCut('u1', input());
		const job = db.read(`jobs/${jobId}`)!;
		expect(job).toMatchObject({ userId: 'u1', status: 'cutting', counted: false, vehicleId: 'v1', metrics: { itemCount: 3, patternsCompleted: 0 } });
		expect(db.read('users/u1')!.usage).toEqual({});
	});
	it('404s for an unknown account and 403s for a suspended one', async () => {
		await expect(startCut('nobody', input())).rejects.toMatchObject({ status: 404 });
		db.store.set('users/u1', { tier: 'pro', status: 'suspended' });
		await expect(startCut('u1', input())).rejects.toMatchObject({ status: 403, code: 'suspended' });
	});
	it('blocks a free user at the monthly limit', async () => {
		db.store.set('users/u1', { tier: 'free', usage: { monthlyCount: 2, monthResetAt: new Date(NOW.getTime() + 86_400_000) } });
		await expect(startCut('u1', input())).rejects.toMatchObject({ status: 403, code: 'limit' });
		expect(db.ids('jobs')).toEqual([]);
	});
	it('lets a user back in once their window has expired', async () => {
		db.store.set('users/u1', { tier: 'free', usage: { monthlyCount: 2, monthResetAt: new Date(NOW.getTime() - 1000) } });
		await expect(startCut('u1', input())).resolves.toBeTruthy();
	});
	it('team seats and admins are unlimited', async () => {
		db = createFakeDb({
			'users/u1': { tier: 'free', shopId: 's1', usage: { monthlyCount: 99, monthResetAt: new Date(NOW.getTime() + 1e9) } },
			'shops/s1': { orgId: 'o1' }, 'orgs/o1': { subscriptionStatus: 'active' },
		});
		await expect(startCut('u1', input())).resolves.toBeTruthy();
		db.store.set('orgs/o1', { subscriptionStatus: 'canceled' });
		await expect(startCut('u1', input())).rejects.toMatchObject({ code: 'limit' });
		db.store.set('users/u1', { tier: 'admin', usage: { monthlyCount: 99, monthResetAt: new Date(NOW.getTime() + 1e9) } });
		await expect(startCut('u1', input())).resolves.toBeTruthy();
	});
});

describe('finishCut', () => {
	const begin = async () => (await startCut('u1', input())).jobId;
	it('counts a completed cut once: usage, monthly rollup and daily stats', async () => {
		const id = await begin();
		await finishCut('u1', id, 'complete', 3);
		const user = db.read('users/u1')!;
		expect(user.usage).toMatchObject({ cutCount: 1, monthlyCount: 1, dailyCount: 1, byMonth: { '2027-03': 1 } });
		expect(db.read(`jobs/${id}`)).toMatchObject({ status: 'complete', counted: true, metrics: expect.objectContaining({ patternsCompleted: 3 }) });
		expect(db.read('stats/cuts/days/2027-03-15')).toMatchObject({ cuts: 1, pieces: 3, byConnection: { unknown: 1 }, bySource: { plotter: 1 } });
	});
	it('is idempotent: retrying a finished cut does not double count', async () => {
		const id = await begin();
		await finishCut('u1', id, 'complete', 3);
		await finishCut('u1', id, 'complete', 3);
		expect(db.read('users/u1')!.usage.cutCount).toBe(1);
		expect(db.read('stats/cuts/days/2027-03-15')!.cuts).toBe(1);
	});
	it('records failures and cancellations without using allowance', async () => {
		const a = await begin();
		await finishCut('u1', a, 'error', 1);
		expect(db.read('users/u1')!.usage).toEqual({});
		expect(db.read(`jobs/${a}`)).toMatchObject({ status: 'error', counted: false, metrics: expect.objectContaining({ patternsCompleted: 1 }) });
		const b = await begin();
		await finishCut('u1', b, 'cancelled', 99);
		expect(db.read(`jobs/${b}`)!.metrics.patternsCompleted).toBe(3);
		expect(db.read('stats/cuts/days/2027-03-15')).toMatchObject({ failed: 1, cancelled: 1 });
	});
	it('rejects invalid statuses and other users\' jobs', async () => {
		const id = await begin();
		await expect(finishCut('u1', id, 'running' as never, 0)).rejects.toThrow(/Invalid status/);
		await expect(finishCut('other', id, 'complete', 0)).rejects.toMatchObject({ status: 404 });
		await expect(finishCut('u1', 'job_missing', 'complete', 0)).rejects.toMatchObject({ status: 404 });
	});
});

describe('recordCut', () => {
	it('creates and counts an already-finished cut in one step', async () => {
		const { jobId } = await recordCut('u1', input({ source: 'download' }));
		expect(db.read(`jobs/${jobId}`)).toMatchObject({ status: 'complete', counted: true, source: 'download' });
		expect(db.read('users/u1')!.usage).toMatchObject({ cutCount: 1, monthlyCount: 1 });
		expect(db.read('stats/cuts/days/2027-03-15')).toMatchObject({ cuts: 1, bySource: { download: 1 } });
	});
	it('enforces the allowance and the account checks', async () => {
		await recordCut('u1', input()); await recordCut('u1', input());
		await expect(recordCut('u1', input())).rejects.toMatchObject({ code: 'limit' });
		await expect(recordCut('nobody', input())).rejects.toMatchObject({ status: 404 });
	});
});
