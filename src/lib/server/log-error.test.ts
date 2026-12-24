import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeDb, type FakeDb } from '../../test/firestore-fake';

let db: FakeDb;
const sendEmail = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('firebase-admin/firestore', async () => (await import('../../test/firestore-fake')).firestoreModule);
vi.mock('$lib/server/firebase-admin', async () => (await import('../../test/firestore-fake')).adminModule(() => db));
vi.mock('$lib/server/email', () => ({ sendEmail }));

import { logServerError } from './log-error';

const opts = { source: 'api' as const, route: '/api/x' };

describe('logServerError', () => {
	beforeEach(() => { db = createFakeDb(); sendEmail.mockClear(); });

	it('creates one doc per fingerprint and alerts staff on the first occurrence', async () => {
		await logServerError(new Error('boom'), { ...opts, uid: 'u1', meta: { a: 1 } });
		const [id] = db.ids('errorLogs');
		expect(db.read(`errorLogs/${id}`)).toMatchObject({ message: 'boom', source: 'api', route: '/api/x', occurrenceCount: 1, uid: 'u1', meta: { a: 1 }, resolvedAt: null, severity: 'error' });
		expect(sendEmail).toHaveBeenCalledTimes(1);
		expect(sendEmail.mock.calls[0][1]).toContain('/api/x');
	});

	it('groups repeats, bumps the count, un-resolves, and does not re-alert', async () => {
		await logServerError(new Error('boom'), opts);
		const [id] = db.ids('errorLogs');
		await db.doc(`errorLogs/${id}`).update({ resolvedAt: new Date() });
		await logServerError(new Error('boom'), opts);
		expect(db.ids('errorLogs')).toHaveLength(1);
		expect(db.read(`errorLogs/${id}`)).toMatchObject({ occurrenceCount: 2, resolvedAt: null });
		expect(sendEmail).toHaveBeenCalledTimes(1);
	});

	it('groups on the first message line only, so ids/amounts do not split groups', async () => {
		await logServerError(new Error('fail\nid=1'), opts);
		await logServerError(new Error('fail\nid=2'), opts);
		expect(db.ids('errorLogs')).toHaveLength(1);
	});

	it('separates different routes and sources', async () => {
		await logServerError(new Error('boom'), opts);
		await logServerError(new Error('boom'), { source: 'webhook', route: '/api/x' });
		await logServerError(new Error('boom'), { ...opts, route: '/api/y' });
		expect(db.ids('errorLogs')).toHaveLength(3);
	});

	it('never emails for warnings', async () => {
		await logServerError(new Error('meh'), { ...opts, severity: 'warning' });
		expect(sendEmail).not.toHaveBeenCalled();
	});

	it('records non-Error values and truncates the stack', async () => {
		await logServerError('plain string', opts);
		const e = new Error('long'); e.stack = 'x'.repeat(5000);
		await logServerError(e, { ...opts, route: '/api/z' });
		const docs = db.ids('errorLogs').map((i) => db.read(`errorLogs/${i}`)!);
		expect(docs.find((d) => d.message === 'plain string')!.stack).toBeNull();
		expect(docs.find((d) => d.message === 'long')!.stack).toHaveLength(2000);
	});

	it('never throws, even when Firestore or email fail', async () => {
		const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
		db.runTransaction = () => { throw new Error('db down'); };
		await expect(logServerError(new Error('x'), opts)).resolves.toBeUndefined();
		db = createFakeDb();
		sendEmail.mockRejectedValueOnce(new Error('smtp'));
		await expect(logServerError(new Error('y'), opts)).resolves.toBeUndefined();
		spy.mockRestore();
	});
});
