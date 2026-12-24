import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeDb, type FakeDb } from '../../../test/firestore-fake';

let db: FakeDb;
vi.mock('$lib/server/firebase-admin', async () => (await import('../../../test/firestore-fake')).adminModule(() => db));

import { ticketPhones, findPhoneMatches, searchAccounts, getAccount } from './match';

const ticket = (over: Record<string, unknown> = {}) => ({ phone: '', subject: '', message: '', messages: [], ...over }) as any;

beforeEach(() => {
	db = createFakeDb({
		'users/u1': { displayName: 'Alice Smith', email: 'alice@example.com', phone: '+15125550100', tier: 'pro' },
		'users/u2': { displayName: 'Bob Jones', email: 'bob@example.com', tier: 'lite' },
		'users/abcdefghijklmnopqrstuvwxyz12': { displayName: 'Carol', email: 'carol@x.com' },
	});
});

describe('ticketPhones', () => {
	it('prefers the form phone, then numbers typed in the subject, message or user replies', () => {
		const out = ticketPhones(ticket({
			phone: '512-555-0100', subject: 'call 737-555-0199', message: 'or (214) 555-0123',
			messages: [{ from: 'user', body: 'also 469-555-0111' }, { from: 'staff', body: 'we will call 999-555-0000' }],
		}));
		expect(out[0]).toEqual({ typed: '512-555-0100', source: 'form' });
		const typed = out.map((o) => o.typed).join(' ');
		expect(typed).toContain('737-555-0199');
		expect(typed).toContain('469-555-0111');
		expect(typed).not.toContain('999-555-0000');
		expect(out.slice(1).every((o) => o.source === 'message')).toBe(true);
	});
	it('returns nothing when no phone is present, and caps at five', () => {
		expect(ticketPhones(ticket({ message: 'hello there' }))).toEqual([]);
		const many = Array.from({ length: 9 }, (_, i) => `512-555-01${10 + i}`).join(' ');
		expect(ticketPhones(ticket({ message: many })).length).toBeLessThanOrEqual(5);
	});
});

describe('findPhoneMatches', () => {
	it('finds an account by a formatted number the requester typed', async () => {
		const m = await findPhoneMatches(ticket({ phone: '(512) 555-0100' }));
		expect(m).toHaveLength(1);
		expect(m[0]).toMatchObject({ uid: 'u1', displayName: 'Alice Smith', tier: 'pro', source: 'form' });
	});
	it('returns [] with no phones or no match', async () => {
		expect(await findPhoneMatches(ticket())).toEqual([]);
		expect(await findPhoneMatches(ticket({ phone: '999-999-9999' }))).toEqual([]);
	});
	it('does not duplicate an account matched by several candidates, and ranks form matches first', async () => {
		db.store.set('users/u3', { displayName: 'Dan', phone: '+17375550199', tier: 'free' });
		const m = await findPhoneMatches(ticket({ phone: '737-555-0199', message: 'my number is 512-555-0100 and 5125550100' }));
		expect(m.map((x) => x.uid)).toEqual(['u3', 'u1']);
		expect(m.map((x) => x.source)).toEqual(['form', 'message']);
	});
});

describe('searchAccounts', () => {
	it('ignores queries shorter than two characters', async () => {
		expect(await searchAccounts(' a ')).toEqual([]);
	});
	it('finds by email prefix and display-name prefix (case-insensitive on the first letter)', async () => {
		expect((await searchAccounts('alice@')).map((a) => a.uid)).toContain('u1');
		expect((await searchAccounts('bob')).map((a) => a.uid)).toContain('u2');
	});
	it('finds by phone and by uid', async () => {
		expect((await searchAccounts('512 555 0100')).map((a) => a.uid)).toContain('u1');
		expect((await searchAccounts('abcdefghijklmnopqrstuvwxyz12')).map((a) => a.uid)).toContain('abcdefghijklmnopqrstuvwxyz12');
	});
	it('fills defaults on sparse profiles', async () => {
		const [b] = await searchAccounts('bob@example.com');
		expect(b).toEqual({ uid: 'u2', displayName: 'Bob Jones', email: 'bob@example.com', phone: null, tier: 'lite' });
	});
	it('returns nothing for unknown queries', async () => {
		expect(await searchAccounts('zzzzzz')).toEqual([]);
	});
});

describe('getAccount', () => {
	it('returns the account or null', async () => {
		expect(await getAccount('u1')).toMatchObject({ uid: 'u1', email: 'alice@example.com' });
		expect(await getAccount('nope')).toBeNull();
	});
});
