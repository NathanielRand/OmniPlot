import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeDb, type FakeDb } from '../../test/firestore-fake';

let db: FakeDb;
vi.mock('firebase-admin/firestore', async () => (await import('../../test/firestore-fake')).firestoreModule);
vi.mock('$lib/server/firebase-admin', async () => (await import('../../test/firestore-fake')).adminModule(() => db));

import { recomputeOrgMember } from './recompute-org-member';

const base = () => ({
	'users/u1': { displayName: 'Sam', email: 'sam@x.com' },
	'shops/s1': { orgId: 'o1' }, 'shops/s2': { orgId: 'o1' }, 'shops/other': { orgId: 'o2' },
});
const member = () => db.read('orgs/o1/members/u1');

beforeEach(() => { db = createFakeDb(base()); });

describe('recomputeOrgMember', () => {
	it('derives a single-shop member from their shop membership', async () => {
		db.store.set('shops/s1/members/u1', { role: 'tech' });
		await recomputeOrgMember('o1', 'u1');
		expect(member()).toMatchObject({ uid: 'u1', orgId: 'o1', role: 'tech', shopIds: ['s1'], directRole: 'tech', displayName: 'Sam', email: 'sam@x.com' });
		expect(member()!.joinedAt).toBeTruthy();
	});
	it('takes the highest role across shops and lists every shop', async () => {
		db.store.set('shops/s1/members/u1', { role: 'tech' });
		db.store.set('shops/s2/members/u1', { role: 'manager' });
		db.store.set('shops/other/members/u1', { role: 'owner' });
		await recomputeOrgMember('o1', 'u1');
		expect(member()).toMatchObject({ role: 'manager', shopIds: ['s1', 's2'] });
	});
	it('keeps joinedAt stable across recomputes', async () => {
		db.store.set('shops/s1/members/u1', { role: 'tech' });
		await recomputeOrgMember('o1', 'u1');
		const first = member()!.joinedAt;
		await recomputeOrgMember('o1', 'u1');
		expect(member()!.joinedAt).toEqual(first);
	});
	it('removes the org membership when nothing grants access any more', async () => {
		db.store.set('orgs/o1/members/u1', { role: 'tech' });
		await recomputeOrgMember('o1', 'u1');
		expect(member()).toBeUndefined();
	});
	it('grants group roles scoped to the group\'s shops and merges with direct access', async () => {
		db.store.set('shops/s1/members/u1', { role: 'tech' });
		db.store.set('orgs/o1/groups/g1', { role: 'manager', shopIds: ['s2'] });
		db.store.set('orgs/o1/groups/g1/groupMembers/u1', { uid: 'u1', orgId: 'o1' });
		await recomputeOrgMember('o1', 'u1');
		expect(member()).toMatchObject({ role: 'manager', shopIds: ['s1', 's2'], directRole: 'tech', directShopIds: ['s1'] });
	});
	it('an org-wide group (null shopIds) makes the member org-wide', async () => {
		db.store.set('orgs/o1/groups/g1', { role: 'manager', shopIds: null });
		db.store.set('orgs/o1/groups/g1/groupMembers/u1', { uid: 'u1', orgId: 'o1' });
		await recomputeOrgMember('o1', 'u1');
		expect(member()).toMatchObject({ role: 'manager', shopIds: null, directRole: null });
	});
	it('ignores deleted groups and groups from other orgs', async () => {
		db.store.set('orgs/o1/groups/ghost/groupMembers/u1', { uid: 'u1', orgId: 'o1' });
		db.store.set('orgs/o2/groups/g9', { role: 'owner', shopIds: null });
		db.store.set('orgs/o2/groups/g9/groupMembers/u1', { uid: 'u1', orgId: 'o2' });
		await recomputeOrgMember('o1', 'u1');
		expect(member()).toBeUndefined();
	});
});
