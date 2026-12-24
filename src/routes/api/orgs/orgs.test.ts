import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeDb, jsonRequest, type FakeDb } from '../../../test/firestore-fake';

let db: FakeDb;
const verifyIdToken = vi.hoisted(() => vi.fn());
vi.mock('firebase-admin/firestore', async () => (await import('../../../test/firestore-fake')).firestoreModule);
vi.mock('$lib/server/firebase-admin', async () => (await import('../../../test/firestore-fake')).adminModule(() => db, { verifyIdToken }));

import * as orgs from './+server';
import * as groups from './[orgId]/groups/+server';
import * as group from './[orgId]/groups/[groupId]/+server';
import * as groupMember from './[orgId]/groups/[groupId]/members/[uid]/+server';
import * as shops from './[orgId]/shops/+server';

const call = (h: any, method: string, body?: unknown, params: Record<string, string> = {}) => h({ request: jsonRequest(method, body), params: { orgId: 'o1', ...params } } as never);
const as = (uid: string | null) => verifyIdToken.mockResolvedValue(uid);

beforeEach(() => {
	db = createFakeDb({
		'users/owner': {}, 'users/mgr': {}, 'users/tech': {}, 'users/admin': { tier: 'admin' }, 'users/t2': { displayName: 'T2' },
		'orgs/o1': { name: 'Acme', plan: 'team', seats: 10, ownerId: 'owner' },
		'orgs/o1/members/owner': { uid: 'owner', role: 'owner' }, 'orgs/o1/members/mgr': { uid: 'mgr', role: 'manager' }, 'orgs/o1/members/tech': { uid: 'tech', role: 'tech' },
		'orgs/o2': { name: 'Other' }, 'orgs/o2/members/owner': { uid: 'owner', role: 'owner' },
		'shops/s1': { orgId: 'o1', name: 'Shop One', plan: 'team', seats: 10, ownerId: 'owner' },
		'shops/s9': { orgId: 'o2', name: 'Elsewhere' },
		'orgs/o1/groups/gTech': { role: 'tech', shopIds: ['s1'], name: 'Techs' },
		'orgs/o1/groups/gOwner': { role: 'owner', shopIds: null, name: 'Owners' },
		'orgs/o1/groups/gOwner/groupMembers/owner': { uid: 'owner', orgId: 'o1', groupId: 'gOwner' },
	});
	as('owner');
});

describe('GET /api/orgs', () => {
	it('requires sign-in', async () => { as(null); expect((await call(orgs.GET, 'GET')).status).toBe(401); });
	it('lists the orgs you belong to with your role there', async () => {
		const { orgs: list } = await (await call(orgs.GET, 'GET')).json();
		expect(list.map((o: any) => [o.id, o.role]).sort()).toEqual([['o1', 'owner'], ['o2', 'owner']]);
		expect(list.find((o: any) => o.id === 'o1')).toMatchObject({ name: 'Acme', plan: 'team' });
	});
	it('skips memberships of orgs that no longer exist, and shows nothing to strangers', async () => {
		db.store.delete('orgs/o2');
		expect((await (await call(orgs.GET, 'GET')).json()).orgs.map((o: any) => o.id)).toEqual(['o1']);
		as('stranger');
		expect((await (await call(orgs.GET, 'GET')).json()).orgs).toEqual([]);
	});
});

describe('POST /api/orgs/[orgId]/groups', () => {
	const make = (body: unknown) => call(groups.POST, 'POST', body);
	it('requires manager or above', async () => {
		as(null); expect((await make({ name: 'x' })).status).toBe(401);
		as('tech'); expect((await make({ name: 'x' })).status).toBe(403);
		as('stranger'); expect((await make({ name: 'x' })).status).toBe(403);
	});
	it('needs a name and defaults to the tech role, org-wide', async () => {
		as('mgr');
		expect((await make({})).status).toBe(400);
		const body = await (await make({ name: 'Crew' })).json();
		expect(body).toMatchObject({ name: 'Crew', role: 'tech', shopIds: null });
		expect(db.read(`orgs/o1/groups/${body.id}`)).toMatchObject({ orgId: 'o1', role: 'tech' });
	});
	it('refuses a role above your own', async () => {
		as('mgr');
		expect((await make({ name: 'x', role: 'owner' })).status).toBe(403);
	});
	it('scopes to shops and rejects shops from another org', async () => {
		as('mgr');
		expect((await make({ name: 'x', shopIds: ['s1'] })).status).toBe(200);
		const bad = await make({ name: 'x', shopIds: ['s1', 's9'] });
		expect(bad.status).toBe(400);
		expect((await bad.json()).error).toContain('s9');
	});
});

describe('PATCH /api/orgs/[orgId]/groups/[groupId]', () => {
	const patch = (groupId: string, body: unknown) => call(group.PATCH, 'PATCH', body, { groupId });
	beforeEach(() => db.store.set('orgs/o1/groups/gTech/groupMembers/tech', { uid: 'tech', orgId: 'o1' }));
	it('requires manager, and a real group', async () => {
		as('tech'); expect((await patch('gTech', { name: 'x' })).status).toBe(403);
		as('mgr'); expect((await patch('nope', { name: 'x' })).status).toBe(404);
	});
	it('renames, changes role and shops, then recomputes every member', async () => {
		as('mgr');
		expect((await patch('gTech', { name: 'Crew', role: 'manager', shopIds: ['s1'] })).status).toBe(200);
		expect(db.read('orgs/o1/groups/gTech')).toMatchObject({ name: 'Crew', role: 'manager' });
		expect(db.read('orgs/o1/members/tech')).toMatchObject({ role: 'manager' });
	});
	it('validates role and shop ownership, and refuses to grant above your own', async () => {
		as('mgr');
		expect((await patch('gTech', { role: 'god' })).status).toBe(400);
		expect((await patch('gTech', { role: 'owner' })).status).toBe(403);
		expect((await patch('gTech', { shopIds: ['s9'] })).status).toBe(400);
		expect(db.read('orgs/o1/groups/gTech')!.role).toBe('tech');
	});
	it('a manager cannot edit a group whose role is above their own', async () => {
		as('mgr');
		expect((await patch('gOwner', { name: 'Hacked' })).status).toBe(403);
		expect((await patch('gOwner', { shopIds: ['s1'] })).status).toBe(403);
		expect(db.read('orgs/o1/groups/gOwner')).toMatchObject({ name: 'Owners', shopIds: null });
	});
	it('an owner can edit any group', async () => {
		expect((await patch('gOwner', { name: 'Founders' })).status).toBe(200);
	});
});

describe('DELETE /api/orgs/[orgId]/groups/[groupId]', () => {
	const del = (groupId: string) => call(group.DELETE, 'DELETE', undefined, { groupId });
	it('removes the group and its members, then recomputes their access', async () => {
		db.store.set('orgs/o1/groups/gTech/groupMembers/t2', { uid: 't2', orgId: 'o1' });
		db.store.set('orgs/o1/members/t2', { role: 'tech' });
		as('mgr');
		expect((await del('gTech')).status).toBe(200);
		expect(db.read('orgs/o1/groups/gTech')).toBeUndefined();
		expect(db.read('orgs/o1/groups/gTech/groupMembers/t2')).toBeUndefined();
		expect(db.read('orgs/o1/members/t2')).toBeUndefined();
	});
	it('requires manager', async () => {
		as('tech'); expect((await del('gTech')).status).toBe(403);
		as(null); expect((await del('gTech')).status).toBe(401);
	});
	it('a manager cannot delete a group above their role', async () => {
		as('mgr');
		expect((await del('gOwner')).status).toBe(403);
		expect(db.read('orgs/o1/groups/gOwner')).toBeDefined();
		expect(db.read('orgs/o1/groups/gOwner/groupMembers/owner')).toBeDefined();
	});
	it('deleting a missing group is a harmless no-op', async () => {
		as('owner');
		expect((await del('ghost')).status).toBe(200);
	});
});

describe('group members', () => {
	const add = (groupId: string, uid: string) => call(groupMember.POST, 'POST', undefined, { groupId, uid });
	const remove = (groupId: string, uid: string) => call(groupMember.DELETE, 'DELETE', undefined, { groupId, uid });
	it('adds a member and grants them the group\'s access', async () => {
		as('mgr');
		expect((await add('gTech', 't2')).status).toBe(200);
		expect(db.read('orgs/o1/groups/gTech/groupMembers/t2')).toMatchObject({ uid: 't2', groupId: 'gTech' });
		expect(db.read('orgs/o1/members/t2')).toMatchObject({ role: 'tech', shopIds: ['s1'] });
	});
	it('validates caller, group, and refuses groups above your role', async () => {
		as(null); expect((await add('gTech', 't2')).status).toBe(401);
		as('tech'); expect((await add('gTech', 't2')).status).toBe(403);
		as('mgr');
		expect((await add('nope', 't2')).status).toBe(404);
		expect((await add('gOwner', 't2')).status).toBe(403);
	});
	it('removes a member (and their derived access)', async () => {
		db.store.set('orgs/o1/groups/gTech/groupMembers/t2', { uid: 't2', orgId: 'o1' });
		db.store.set('orgs/o1/members/t2', { role: 'tech' });
		as('mgr');
		expect((await remove('gTech', 't2')).status).toBe(200);
		expect(db.read('orgs/o1/members/t2')).toBeUndefined();
	});
	it('anyone can leave a group themselves, but others need manager', async () => {
		db.store.set('orgs/o1/groups/gTech/groupMembers/tech', { uid: 'tech', orgId: 'o1' });
		as('tech');
		expect((await remove('gTech', 'tech')).status).toBe(200);
		db.store.set('orgs/o1/groups/gTech/groupMembers/t2', { uid: 't2', orgId: 'o1' });
		expect((await remove('gTech', 't2')).status).toBe(403);
		as(null); expect((await remove('gTech', 't2')).status).toBe(401);
	});
	it('a manager cannot remove someone from a group above their role', async () => {
		as('mgr');
		expect((await remove('gOwner', 'owner')).status).toBe(403);
		expect(db.read('orgs/o1/groups/gOwner/groupMembers/owner')).toBeDefined();
	});
});

describe('/api/orgs/[orgId]/shops', () => {
	it('GET lists the org\'s shops for any member only', async () => {
		as('tech');
		const { shops: list } = await (await call(shops.GET, 'GET')).json();
		expect(list).toEqual([expect.objectContaining({ id: 's1', name: 'Shop One', orgId: 'o1' })]);
		as('stranger'); expect((await call(shops.GET, 'GET')).status).toBe(403);
		as(null); expect((await call(shops.GET, 'GET')).status).toBe(401);
	});
	it('POST creates a shop with the creator as its owner, inheriting the org plan', async () => {
		as('mgr');
		expect((await call(shops.POST, 'POST', {})).status).toBe(400);
		const body = await (await call(shops.POST, 'POST', { name: 'Shop Two' })).json();
		expect(body).toMatchObject({ orgId: 'o1', name: 'Shop Two', plan: 'team', seats: 10, ownerId: 'mgr' });
		expect(db.read(`shops/${body.id}/members/mgr`)).toMatchObject({ role: 'owner' });
		expect(db.read('orgs/o1/members/mgr')!.shopIds).toContain(body.id);
	});
	it('POST requires manager and an existing org', async () => {
		as('tech'); expect((await call(shops.POST, 'POST', { name: 'x' })).status).toBe(403);
		as('admin'); expect((await call(shops.POST, 'POST', { name: 'x' }, { orgId: 'ghost' })).status).toBe(404);
	});
});
