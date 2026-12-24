import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeDb, jsonRequest, Timestamp, type FakeDb } from '../../../test/firestore-fake';

let db: FakeDb;
const verifyIdToken = vi.hoisted(() => vi.fn());
const sendWelcomeEmail = vi.hoisted(() => vi.fn());
vi.mock('firebase-admin/firestore', async () => (await import('../../../test/firestore-fake')).firestoreModule);
vi.mock('$lib/server/firebase-admin', async () => {
	const m = (await import('../../../test/firestore-fake')).adminModule(() => db, { verifyIdToken });
	return { ...m, verifyIdToken };
});
vi.mock('$lib/server/email', () => ({ sendWelcomeEmail }));

import * as clearHistory from './clear-history/+server';
import * as logSession from './log-session/+server';
import * as sessions from './sessions/+server';
import * as welcome from './welcome/+server';

const ev = (method: string, body?: unknown, headers: Record<string, string> = {}) => ({
	request: new Request('http://localhost/x', { method, headers: { authorization: 'Bearer t', 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }),
}) as never;
const as = (uid: string | null) => verifyIdToken.mockResolvedValue(uid);

beforeEach(() => {
	db = createFakeDb({ 'users/u1': { email: 'a@x.com', displayName: 'Ann' } });
	sendWelcomeEmail.mockReset().mockResolvedValue(undefined);
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('no network in tests')));
	as('u1');
});

describe('clear-history', () => {
	it('requires sign-in', async () => {
		as(null);
		expect((await clearHistory.POST(ev('POST'))).status).toBe(401);
	});
	it('deletes only the caller\'s jobs, in batches, and reports the count', async () => {
		const seed: Record<string, unknown> = { 'jobs/other': { userId: 'u2' } };
		for (let i = 0; i < 1201; i++) seed[`jobs/j${i}`] = { userId: 'u1' };
		db = createFakeDb({ ...seed, 'users/u1': {} });
		const body = await (await clearHistory.POST(ev('POST'))).json();
		expect(body).toEqual({ ok: true, deleted: 1201 });
		expect(db.ids('jobs')).toEqual(['other']);
	});
	it('reports a 500 without leaking details', async () => {
		verifyIdToken.mockImplementationOnce(async () => { throw new Error('boom'); });
		const res = await clearHistory.POST(ev('POST'));
		expect(res.status).toBe(500);
		expect(JSON.stringify(await res.json())).not.toContain('boom');
	});
});

describe('sessions + log-session', () => {
	const UA_CHROME_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0 Safari/537.36';
	it('both require sign-in', async () => {
		as(null);
		expect((await sessions.GET(ev('GET'))).status).toBe(401);
		expect((await logSession.POST(ev('POST', {}))).status).toBe(401);
	});
	it('logs a session with parsed browser, OS and device, and marks the user active', async () => {
		const res = await logSession.POST(ev('POST', { sessionId: 's-1' }, { 'user-agent': UA_CHROME_WIN, 'x-forwarded-for': '10.0.0.5' }));
		const { id } = await res.json();
		expect(db.read(`users/u1/sessions/${id}`)).toMatchObject({ sessionId: 's-1', ip: '10.0.0.5', browser: 'Chrome', browserVersion: '120', os: 'Windows', osVersion: '10 / 11', device: 'desktop', city: 'Local network' });
		expect(db.read('users/u1')!.lastActiveAt).toBeTruthy();
	});
	it.each([
		['Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) Version/17.2 Safari/604', 'Safari', 'iOS', '17.2', 'mobile'],
		['Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X) Version/16.0 Safari/604', 'Safari', 'Unknown', '', 'tablet'],
		['Mozilla/5.0 (Linux; Android 14; Pixel) Chrome/121.0 Mobile Safari/537', 'Chrome', 'Android', '14', 'mobile'],
		['Mozilla/5.0 (Linux; Android 13; Tab) Chrome/121.0 Safari/537', 'Chrome', 'Android', '13', 'tablet'],
		['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Firefox/121.0', 'Firefox', 'macOS', '10.15.7', 'desktop'],
		['Mozilla/5.0 (Windows NT 10.0) Chrome/120.0 Edg/120.0', 'Edge', 'Windows', '10 / 11', 'desktop'],
		['Mozilla/5.0 (Windows NT 6.1) Chrome/100.0 OPR/90.0', 'Opera', 'Windows', '7', 'desktop'],
		['Mozilla/5.0 (X11; Linux x86_64) Firefox/100.0', 'Firefox', 'Linux', '', 'desktop'],
		['curl/8', 'Unknown', 'Unknown', '', 'desktop'],
	])('parses %s', async (ua, browser, os, osVersion, device) => {
		const { id } = await (await logSession.POST(ev('POST', {}, { 'user-agent': ua, 'x-forwarded-for': '127.0.0.1' }))).json();
		expect(db.read(`users/u1/sessions/${id}`)).toMatchObject({ browser, os, osVersion, device });
	});
	it('geolocates public IPs and falls back to blanks when the lookup fails', async () => {
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true, city: 'Austin', region: 'Texas', country: 'United States', country_code: 'US' }) }));
		let r = await (await logSession.POST(ev('POST', {}, { 'x-forwarded-for': '8.8.8.8, 10.0.0.1' }))).json();
		expect(db.read(`users/u1/sessions/${r.id}`)).toMatchObject({ ip: '8.8.8.8', city: 'Austin', countryCode: 'US' });
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ success: false }) }));
		r = await (await logSession.POST(ev('POST', {}, { 'x-real-ip': '8.8.4.4' }))).json();
		expect(db.read(`users/u1/sessions/${r.id}`)).toMatchObject({ ip: '8.8.4.4', city: '', country: '' });
	});
	it('tolerates a missing or invalid body', async () => {
		const res = await logSession.POST({ request: new Request('http://x', { method: 'POST', headers: { authorization: 'Bearer t' }, body: 'not json' }) } as never);
		expect(res.status).toBe(200);
	});
	it('GET lists the newest sessions first with defaults filled in', async () => {
		db = createFakeDb({
			'users/u1/sessions/a': { createdAt: Timestamp.fromMillis(1000), browser: 'Chrome' },
			'users/u1/sessions/b': { createdAt: Timestamp.fromMillis(2000) },
		});
		const { sessions: list } = await (await sessions.GET(ev('GET'))).json();
		expect(list.map((s: any) => s.id)).toEqual(['b', 'a']);
		expect(list[0]).toMatchObject({ browser: 'Unknown', device: 'desktop', createdAt: 2000, ip: '' });
	});
});

describe('welcome', () => {
	it('requires sign-in', async () => {
		as(null);
		expect((await welcome.POST(ev('POST'))).status).toBe(401);
		expect(sendWelcomeEmail).not.toHaveBeenCalled();
	});
	it('sends once and records it', async () => {
		expect((await welcome.POST(ev('POST'))).status).toBe(200);
		expect(sendWelcomeEmail).toHaveBeenCalledWith('a@x.com', 'Ann');
		expect(db.read('users/u1')!.welcomeEmailSent).toBe(true);
		await welcome.POST(ev('POST'));
		expect(sendWelcomeEmail).toHaveBeenCalledTimes(1);
	});
	it('a failed email never blocks sign-up and is still marked sent', async () => {
		sendWelcomeEmail.mockRejectedValueOnce(new Error('resend down'));
		expect((await welcome.POST(ev('POST'))).status).toBe(200);
		expect(db.read('users/u1')!.welcomeEmailSent).toBe(true);
	});
	it('500s when the profile is missing and cannot be updated', async () => {
		db = createFakeDb();
		expect((await welcome.POST(ev('POST'))).status).toBe(500);
	});
});
