import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeDb, jsonRequest, Timestamp, type FakeDb } from '../../../test/firestore-fake';

let db: FakeDb;
const verifyIdToken = vi.hoisted(() => vi.fn());
vi.mock('firebase-admin/firestore', async () => (await import('../../../test/firestore-fake')).firestoreModule);
vi.mock('$lib/server/firebase-admin', async () => (await import('../../../test/firestore-fake')).adminModule(() => db, { verifyIdToken }));
vi.mock('$lib/server/plans', async () => {
	const { mergePlanSettings } = await import('$lib/plans');
	return { getPlanSettings: async () => mergePlanSettings({}) };
});

import * as shops from './+server';
import * as invites from './[shopId]/invites/+server';
import * as member from './[shopId]/members/[uid]/+server';
import * as invite from './invites/[token]/+server';
import * as accept from './invites/[token]/accept/+server';

const call = (h: any, method: string, body?: unknown, params: Record<string, string> = {}) => h({ request: jsonRequest(method, body), params } as never);
const as = (uid: string | null) => verifyIdToken.mockResolvedValue(uid);

beforeEach(() => {
	db = createFakeDb({
		'users/owner': { tier: 'pro', shopId: 's1', shopRole: 'owner' },
		'users/owner2': { tier: 'pro', shopId: 's1', shopRole: 'owner' },
		'users/mgr': { tier: 'pro', shopId: 's1', shopRole: 'manager' },
		'users/tech': { tier: 'pro', shopId: 's1', shopRole: 'tech' },
		'users/new': { displayName: 'New Person', email: 'new@x.com' },
		'users/admin': { tier: 'admin' },
		'shops/s1': { name: 'Wraps Co', orgId: 'o1' },
		'shops/s1/members/owner': { role: 'owner' }, 'shops/s1/members/owner2': { role: 'owner' },
		'shops/s1/members/mgr': { role: 'manager' }, 'shops/s1/members/tech': { role: 'tech' },
		'orgs/o1': { ownerId: 'owner' },
	});
	as('owner');
});

describe('POST /api/shops (create)', () => {
	it('requires sign-in and a name', async () => {
		as(null);
		expect((await call(shops.POST, 'POST', { name: 'X' })).status).toBe(401);
		as('new');
		expect((await call(shops.POST, 'POST', {})).status).toBe(400);
		expect((await call(shops.POST, 'POST', { name: 5 })).status).toBe(400);
	});
	it('creates the org, shop and owner memberships and points the user at them', async () => {
		as('new');
		const res = await call(shops.POST, 'POST', { name: 'Radford Wraps', plan: 'team' });
		const body = await res.json();
		expect(body).toMatchObject({ name: 'Radford Wraps', plan: 'team', seats: 10, ownerId: 'new' });
		expect(db.read(`shops/${body.id}`)).toMatchObject({ orgId: body.orgId, ownerId: 'new', subscriptionStatus: null });
		expect(db.read(`shops/${body.id}/members/new`)).toMatchObject({ role: 'owner' });
		expect(db.read(`orgs/${body.orgId}/members/new`)).toMatchObject({ role: 'owner', shopIds: [body.id], directRole: 'owner' });
		expect(db.read('users/new')).toMatchObject({ shopId: body.id, shopRole: 'owner' });
	});
	it('defaults unknown plans to starter', async () => {
		as('new');
		expect((await (await call(shops.POST, 'POST', { name: 'X', plan: 'platinum' })).json()).plan).toBe('starter');
	});
});

describe('POST /api/shops/[shopId]/invites', () => {
	const make = (body: unknown) => call(invites.POST, 'POST', body, { shopId: 's1' });
	it('requires sign-in', async () => { as(null); expect((await make({})).status).toBe(401); });
	it('only managers and owners can invite', async () => {
		as('tech'); expect((await make({ role: 'tech' })).status).toBe(403);
		as('stranger'); expect((await make({ role: 'tech' })).status).toBe(403);
	});
	it('creates a 7 day pending invite and defaults to tech', async () => {
		as('mgr');
		const body = await (await make({ email: 'a@x.com' })).json();
		expect(body).toMatchObject({ shopId: 's1', shopName: 'Wraps Co', role: 'tech', email: 'a@x.com', status: 'pending', createdBy: 'mgr' });
		expect(new Date(body.expiresAt).getTime() - new Date(body.createdAt).getTime()).toBe(7 * 86400_000);
		expect(db.read(`shopInvites/${body.id}`)).toMatchObject({ status: 'pending' });
	});
	it('refuses to grant a role above your own', async () => {
		as('mgr');
		expect((await make({ role: 'owner' })).status).toBe(403);
		as('owner');
		expect((await make({ role: 'owner' })).status).toBe(200);
	});
	it('404s for a missing shop (admin bypass reaches it)', async () => {
		as('admin');
		expect((await call(invites.POST, 'POST', { role: 'tech' }, { shopId: 'nope' })).status).toBe(404);
	});
});

describe('PATCH /api/shops/[shopId]/members/[uid]', () => {
	const patch = (uid: string, role: unknown) => call(member.PATCH, 'PATCH', { role }, { shopId: 's1', uid });
	it('requires manager or above, and a valid role', async () => {
		as(null); expect((await patch('tech', 'manager')).status).toBe(401);
		as('tech'); expect((await patch('tech', 'manager')).status).toBe(403);
		as('owner'); expect((await patch('tech', 'god')).status).toBe(400);
		expect((await patch('tech', undefined)).status).toBe(400);
	});
	it('updates the member, their user profile, and recomputes the org membership', async () => {
		expect((await patch('tech', 'manager')).status).toBe(200);
		expect(db.read('shops/s1/members/tech')!.role).toBe('manager');
		expect(db.read('users/tech')!.shopRole).toBe('manager');
		expect(db.read('orgs/o1/members/tech')).toMatchObject({ role: 'manager' });
	});
	it('cannot grant a role above your own', async () => {
		as('mgr');
		expect((await patch('tech', 'owner')).status).toBe(403);
		expect(db.read('shops/s1/members/tech')!.role).toBe('tech');
	});
	it('a manager cannot change an owner\'s role', async () => {
		as('mgr');
		expect((await patch('owner', 'tech')).status).toBe(403);
		expect(db.read('shops/s1/members/owner')!.role).toBe('owner');
		expect(db.read('users/owner')!.shopRole).toBe('owner');
	});
	it('an owner can still change another owner', async () => {
		expect((await patch('owner2', 'manager')).status).toBe(200);
	});
	it('never demotes the last owner', async () => {
		db.store.delete('shops/s1/members/owner2');
		expect((await patch('owner', 'tech')).status).toBe(409);
		expect(db.read('shops/s1/members/owner')!.role).toBe('owner');
	});
	it('platform admins can manage any shop', async () => {
		as('admin');
		expect((await patch('owner2', 'tech')).status).toBe(200);
	});
});

describe('DELETE /api/shops/[shopId]/members/[uid]', () => {
	const del = (uid: string) => call(member.DELETE, 'DELETE', undefined, { shopId: 's1', uid });
	it('requires sign-in; techs cannot remove other people', async () => {
		as(null); expect((await del('mgr')).status).toBe(401);
		as('tech'); expect((await del('mgr')).status).toBe(403);
	});
	it('a manager removes a tech: membership, user shop fields and org membership all go', async () => {
		db.store.set('orgs/o1/members/tech', { role: 'tech' });
		as('mgr');
		expect((await del('tech')).status).toBe(200);
		expect(db.read('shops/s1/members/tech')).toBeUndefined();
		expect(db.read('users/tech')).toMatchObject({ shopId: null, shopRole: null });
		expect(db.read('orgs/o1/members/tech')).toBeUndefined();
	});
	it('a manager cannot remove an owner', async () => {
		as('mgr');
		expect((await del('owner2')).status).toBe(403);
		expect(db.read('shops/s1/members/owner2')).toBeDefined();
	});
	it('anyone may leave on their own, but the last owner may not', async () => {
		as('tech');
		expect((await del('tech')).status).toBe(200);
		db.store.delete('shops/s1/members/owner2');
		as('owner');
		expect((await del('owner')).status).toBe(409);
	});
	it('does not clear a user\'s shop fields when they now belong to a different shop', async () => {
		db.store.set('users/tech', { shopId: 'other', shopRole: 'owner' });
		as('mgr');
		await del('tech');
		expect(db.read('users/tech')).toMatchObject({ shopId: 'other', shopRole: 'owner' });
	});
});

describe('invites/[token]', () => {
	beforeEach(() => db.store.set('shopInvites/tok', { shopId: 's1', role: 'tech', status: 'pending', expiresAt: Timestamp.fromMillis(Date.now() + 86400_000) }));
	it('DELETE revokes an invite — managers only', async () => {
		as(null); expect((await call(invite.DELETE, 'DELETE', undefined, { token: 'tok' })).status).toBe(401);
		as('tech'); expect((await call(invite.DELETE, 'DELETE', undefined, { token: 'tok' })).status).toBe(403);
		as('mgr');
		expect((await call(invite.DELETE, 'DELETE', undefined, { token: 'missing' })).status).toBe(404);
		expect((await call(invite.DELETE, 'DELETE', undefined, { token: 'tok' })).status).toBe(200);
		expect(db.read('shopInvites/tok')!.status).toBe('revoked');
	});
	describe('accept', () => {
		const acceptAs = (uid: string | null, token = 'tok') => { as(uid); return call(accept.POST, 'POST', undefined, { token }); };
		it('requires sign-in and a real invite', async () => {
			expect((await acceptAs(null)).status).toBe(401);
			expect((await acceptAs('new', 'missing')).status).toBe(404);
		});
		it('joins the shop, updates the profile, marks the invite used and recomputes the org membership', async () => {
			const res = await acceptAs('new');
			expect(await res.json()).toEqual({ shopId: 's1', role: 'tech' });
			expect(db.read('shops/s1/members/new')).toMatchObject({ role: 'tech', displayName: 'New Person', email: 'new@x.com' });
			expect(db.read('users/new')).toMatchObject({ shopId: 's1', shopRole: 'tech' });
			expect(db.read('shopInvites/tok')!.status).toBe('accepted');
			expect(db.read('orgs/o1/members/new')).toMatchObject({ role: 'tech', shopIds: ['s1'] });
		});
		it('a used or revoked invite cannot be used again', async () => {
			await acceptAs('new');
			expect((await acceptAs('new')).status).toBe(409);
			db.store.set('shopInvites/tok2', { shopId: 's1', role: 'tech', status: 'revoked' });
			expect((await acceptAs('new', 'tok2')).status).toBe(409);
		});
		it('an expired invite is refused', async () => {
			db.store.set('shopInvites/old', { shopId: 's1', role: 'tech', status: 'pending', expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
			expect((await acceptAs('new', 'old')).status).toBe(409);
			expect(db.read('shops/s1/members/new')).toBeUndefined();
		});
	});
});
