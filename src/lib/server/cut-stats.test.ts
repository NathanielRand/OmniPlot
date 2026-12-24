import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createFakeDb, Timestamp, type FakeDb } from '../../test/firestore-fake';

let db: FakeDb;
vi.mock('firebase-admin/firestore', async () => (await import('../../test/firestore-fake')).firestoreModule);
vi.mock('$lib/server/firebase-admin', async () => (await import('../../test/firestore-fake')).adminModule(() => db));

import { toDate, jobStatus, jobPieces, jobDate, isReconstructed, jobSubjects, cutTotalsByDay, RECONSTRUCTED_LABEL } from './cut-stats';

const NOW = new Date('2027-03-15T12:00:00Z');
beforeEach(() => { db = createFakeDb(); vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => vi.useRealTimers());

describe('toDate', () => {
	it('understands timestamps, dates, strings and numbers', () => {
		expect(toDate(Timestamp.fromDate(NOW))).toEqual(NOW);
		expect(toDate(NOW)).toBe(NOW);
		expect(toDate('2027-03-15T12:00:00Z')).toEqual(NOW);
		expect(toDate(NOW.getTime())).toEqual(NOW);
		expect(toDate('garbage')).toBeNull();
		expect(toDate(null)).toBeNull();
		expect(toDate({})).toBeNull();
	});
});

describe('jobStatus', () => {
	it('normalises legacy names and unknown values', () => {
		expect(jobStatus({ status: 'completed' })).toBe('complete');
		expect(jobStatus({ status: 'failed' })).toBe('error');
		expect(jobStatus({ status: 'cancelled' })).toBe('cancelled');
		expect(jobStatus({ status: 'whatever' })).toBe('complete');
	});
	it('marks a cut stuck for over two hours as interrupted', () => {
		const old = new Date(NOW.getTime() - 3 * 3600_000);
		const fresh = new Date(NOW.getTime() - 5 * 60_000);
		expect(jobStatus({ status: 'cutting', updatedAt: fresh }, NOW.getTime())).toBe('cutting');
		expect(jobStatus({ status: 'cutting', updatedAt: old }, NOW.getTime())).toBe('interrupted');
		expect(jobStatus({ status: 'cutting', createdAt: old }, NOW.getTime())).toBe('interrupted');
		expect(jobStatus({ status: 'cutting' }, NOW.getTime())).toBe('cutting');
	});
});

describe('job helpers', () => {
	it('counts pieces: all of them when complete, capped partial otherwise', () => {
		expect(jobPieces({ status: 'complete', metrics: { itemCount: 5, patternsCompleted: 1 } })).toEqual({ total: 5, done: 5 });
		expect(jobPieces({ status: 'error', metrics: { itemCount: 5, patternsCompleted: 9 } })).toEqual({ total: 5, done: 5 });
		expect(jobPieces({ status: 'error', metrics: { itemCount: 5, patternsCompleted: 2 } })).toEqual({ total: 5, done: 2 });
		expect(jobPieces({})).toEqual({ total: 0, done: 0 });
	});
	it('dates a job by completion, falling back to creation', () => {
		expect(jobDate({ completedAt: NOW, createdAt: new Date(0) })).toEqual(NOW);
		expect(jobDate({ completedAt: null, createdAt: NOW })).toEqual(NOW);
		expect(jobDate({})).toBeNull();
	});
	it('flags reconstructed jobs', () => {
		expect(isReconstructed({ backfilled: true })).toBe(true);
		expect(isReconstructed({})).toBe(false);
	});
});

describe('jobSubjects', () => {
	it('uses the stored subject, then a vehicle lookup, then fallbacks', async () => {
		db = createFakeDb({
			'vehicles/v1': { make: 'Tesla', model: 'Model 3', year: 2024 },
			'vehicles/v2': { projectType: 'building', propertyLabel: '12 Main St' },
		});
		const jobs = [{ subject: 'Given' }, { vehicleId: 'v1' }, { vehicleId: 'v2' }, { vehicleId: 'gone' }, { name: 'Named' }, {}, { backfilled: true, subject: 'x' }, { vehicle: { make: 'Ford', model: 'F150' } }];
		const label = await jobSubjects(jobs);
		expect(jobs.map(label)).toEqual(['Given', '2024 Tesla Model 3', '12 Main St', 'gone', 'Named', 'Untitled', RECONSTRUCTED_LABEL, 'Ford F150']);
	});
	it('skips the lookup when nothing needs one', async () => {
		const spy = vi.spyOn(db, 'getAll');
		await jobSubjects([{ subject: 'a' }]);
		expect(spy).not.toHaveBeenCalled();
	});
});

describe('cutTotalsByDay', () => {
	it('builds every day in the range and reads recorded daily stats', async () => {
		db = createFakeDb({ 'stats/cuts/days/2027-03-14': { date: '2027-03-14', cuts: 4, pieces: 9, failed: 1, cancelled: 2 } });
		const days = await cutTotalsByDay(new Date('2027-03-13T00:00:00Z'), []);
		expect([...days.keys()]).toEqual(['2027-03-13', '2027-03-14', '2027-03-15']);
		expect(days.get('2027-03-14')).toEqual({ date: '2027-03-14', cuts: 4, pieces: 9, failed: 1, cancelled: 2 });
		expect(days.get('2027-03-13')!.cuts).toBe(0);
	});
	it('fills days that have no recorded stats from legacy jobs', async () => {
		const jobs = [
			{ status: 'complete', completedAt: new Date('2027-03-13T10:00:00Z'), metrics: { itemCount: 3 } },
			{ status: 'error', createdAt: new Date('2027-03-13T11:00:00Z') },
			{ status: 'cancelled', createdAt: new Date('2027-03-13T12:00:00Z') },
			{ status: 'complete', completedAt: new Date('2027-03-01T00:00:00Z'), metrics: { itemCount: 1 } },
			{ status: 'complete' },
		];
		const days = await cutTotalsByDay(new Date('2027-03-13T00:00:00Z'), jobs);
		expect(days.get('2027-03-13')).toMatchObject({ cuts: 1, pieces: 3, failed: 1, cancelled: 1 });
	});
	it('does not double count a day that has recorded stats, except reconstructed jobs', async () => {
		db = createFakeDb({ 'stats/cuts/days/2027-03-14': { date: '2027-03-14', cuts: 1, pieces: 1 } });
		const jobs = [
			{ status: 'complete', completedAt: new Date('2027-03-14T10:00:00Z'), metrics: { itemCount: 5 } },
			{ status: 'complete', backfilled: true, completedAt: new Date('2027-03-14T11:00:00Z'), metrics: { itemCount: 2 } },
		];
		const days = await cutTotalsByDay(new Date('2027-03-14T00:00:00Z'), jobs);
		expect(days.get('2027-03-14')).toMatchObject({ cuts: 2, pieces: 3 });
	});
});
