import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeDb, type FakeDb } from '../../test/firestore-fake';

let db: FakeDb;
const verifyIdToken = vi.hoisted(() => vi.fn());
vi.mock('$lib/server/firebase-admin', async () => (await import('../../test/firestore-fake')).adminModule(() => db, { verifyIdToken }));

import { ROLE_RANK, roleAtLeast, roleOutranks, maxRole, requireUid, isPlatformAdmin, getShopRole, isLastOwner } from './shop-auth';
import { getOrgRole } from './org-auth';

beforeEach(() => {
	db = createFakeDb({
		'users/admin': { tier: 'admin' }, 'users/owner': { tier: 'pro' }, 'users/tech': { tier: 'pro' },
		'shops/s/members/owner': { role: 'owner' }, 'shops/s/members/tech': { role: 'tech' }, 'shops/s/members/admin': { role: 'tech' },
		'orgs/o/members/owner': { role: 'owner' }, 'orgs/o/members/tech': { role: 'tech' },
	});
	verifyIdToken.mockReset();
});

describe('role ordering', () => {
	it('ranks tech < manager < owner', () => {
		expect(ROLE_RANK).toEqual({ tech: 1, manager: 2, owner: 3 });
		expect(roleAtLeast('manager', 'tech')).toBe(true);
		expect(roleAtLeast('tech', 'manager')).toBe(false);
		expect(roleAtLeast('owner', 'owner')).toBe(true);
	});
	it('outranks is strict', () => {
		expect(roleOutranks('owner', 'manager')).toBe(true);
		expect(roleOutranks('manager', 'manager')).toBe(false);
	});
	it('maxRole picks the higher role', () => {
		expect(maxRole('tech', 'manager')).toBe('manager');
		expect(maxRole('owner', 'tech')).toBe('owner');
	});
});

describe('requireUid', () => {
	it('passes the authorization header through to token verification', async () => {
		verifyIdToken.mockResolvedValue('u1');
		const uid = await requireUid(new Request('http://x', { headers: { authorization: 'Bearer abc' } }));
		expect(uid).toBe('u1');
		expect(verifyIdToken).toHaveBeenCalledWith('Bearer abc');
	});
	it('passes null when there is no header', async () => {
		verifyIdToken.mockResolvedValue(null);
		expect(await requireUid(new Request('http://x'))).toBeNull();
		expect(verifyIdToken).toHaveBeenCalledWith(null);
	});
});

describe('shop roles', () => {
	it('identifies platform admins by tier', async () => {
		expect(await isPlatformAdmin('admin')).toBe(true);
		expect(await isPlatformAdmin('owner')).toBe(false);
		expect(await isPlatformAdmin('nobody')).toBe(false);
	});
	it('reads the membership role', async () => {
		expect(await getShopRole('s', 'owner')).toBe('owner');
		expect(await getShopRole('s', 'tech')).toBe('tech');
		expect(await getShopRole('s', 'stranger')).toBeNull();
	});
	it('gives platform admins owner on every shop, even over a lower membership', async () => {
		expect(await getShopRole('s', 'admin')).toBe('owner');
		expect(await getShopRole('other-shop', 'admin')).toBe('owner');
	});
	it('detects the last owner', async () => {
		expect(await isLastOwner('s', 'owner')).toBe(true);
		expect(await isLastOwner('s', 'tech')).toBe(false);
		db.store.set('shops/s/members/second', { role: 'owner' });
		expect(await isLastOwner('s', 'owner')).toBe(false);
	});
});

describe('org roles', () => {
	it('reads org membership and applies the admin bypass', async () => {
		expect(await getOrgRole('o', 'owner')).toBe('owner');
		expect(await getOrgRole('o', 'tech')).toBe('tech');
		expect(await getOrgRole('o', 'stranger')).toBeNull();
		expect(await getOrgRole('o', 'admin')).toBe('owner');
	});
});
