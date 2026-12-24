import { describe, it, expect } from 'vitest';
import { createFakeDb, FieldValue, Timestamp } from './firestore-fake';

describe('fake firestore', () => {
	it('sets, reads and deletes documents', async () => {
		const db = createFakeDb();
		await db.doc('users/a').set({ name: 'A', n: { x: 1 } });
		const snap = await db.doc('users/a').get();
		expect(snap.exists).toBe(true);
		expect(snap.data()).toEqual({ name: 'A', n: { x: 1 } });
		await db.doc('users/a').delete();
		expect((await db.doc('users/a').get()).exists).toBe(false);
	});

	it('returns copies so callers cannot mutate stored data', async () => {
		const db = createFakeDb({ 'users/a': { n: { x: 1 } } });
		const d = (await db.doc('users/a').get()).data()!;
		d.n.x = 99;
		expect(db.read('users/a')).toEqual({ n: { x: 1 } });
	});

	it('merges deeply on set(merge) but replaces without it', async () => {
		const db = createFakeDb({ 'u/1': { a: 1, sub: { x: 1, y: 2 } } });
		await db.doc('u/1').set({ sub: { x: 9 } }, { merge: true });
		expect(db.read('u/1')).toEqual({ a: 1, sub: { x: 9, y: 2 } });
		await db.doc('u/1').set({ b: 2 });
		expect(db.read('u/1')).toEqual({ b: 2 });
	});

	it('update() writes dotted paths and refuses missing docs', async () => {
		const db = createFakeDb({ 'u/1': { sub: { x: 1 } } });
		await db.doc('u/1').update({ 'sub.y': 2, top: 3 });
		expect(db.read('u/1')).toEqual({ sub: { x: 1, y: 2 }, top: 3 });
		await expect(db.doc('u/none').update({ a: 1 })).rejects.toMatchObject({ code: 5 });
	});

	it('create() rejects duplicates with code 6', async () => {
		const db = createFakeDb();
		await db.doc('c/1').create({ a: 1 });
		await expect(db.doc('c/1').create({ a: 2 })).rejects.toMatchObject({ code: 6 });
		expect(db.read('c/1')).toEqual({ a: 1 });
	});

	it('applies field-value sentinels', async () => {
		const db = createFakeDb({ 'u/1': { n: 2, tags: ['a'], gone: 1 } });
		await db.doc('u/1').update({ n: FieldValue.increment(3), tags: FieldValue.arrayUnion('a', 'b'), gone: FieldValue.delete(), at: FieldValue.serverTimestamp() });
		const d = db.read('u/1')!;
		expect(d.n).toBe(5);
		expect(d.tags).toEqual(['a', 'b']);
		expect('gone' in d).toBe(false);
		expect(d.at).toBeInstanceOf(Timestamp);
	});

	it('queries with where / orderBy / limit / offset and ignores sub-collections', async () => {
		const db = createFakeDb({
			'items/1': { k: 'a', n: 3 }, 'items/2': { k: 'b', n: 1 }, 'items/3': { k: 'a', n: 2 }, 'items/1/sub/x': { k: 'a' },
		});
		const a = await db.collection('items').where('k', '==', 'a').orderBy('n').get();
		expect(a.docs.map((d) => d.id)).toEqual(['3', '1']);
		expect((await db.collection('items').orderBy('n', 'desc').limit(1).get()).docs[0].id).toBe('1');
		expect((await db.collection('items').orderBy('n').offset(1).get()).size).toBe(2);
		expect((await db.collection('items').where('n', '>=', 2).get()).size).toBe(2);
		expect((await db.collection('items').where('k', 'in', ['b']).get()).docs[0].id).toBe('2');
		expect((await db.collection('items').where('x', '==', 1).get()).empty).toBe(true);
	});

	it('supports collection groups and nested field filters', async () => {
		const db = createFakeDb({ 'shops/s1/members/u1': { role: 'owner' }, 'shops/s2/members/u1': { role: 'tech' }, 'users/u1': { subscription: { stripeCustomerId: 'cus_1' } } });
		expect((await db.collectionGroup('members').where('role', '==', 'owner').get()).size).toBe(1);
		expect((await db.collection('users').where('subscription.stripeCustomerId', '==', 'cus_1').get()).size).toBe(1);
	});

	it('runs transactions and batches', async () => {
		const db = createFakeDb({ 'c/1': { n: 1 } });
		const out = await db.runTransaction(async (tx) => {
			const s = await tx.get(db.doc('c/1'));
			tx.update(db.doc('c/1'), { n: (s.data()!.n as number) + 1 });
			return 'ok';
		});
		expect(out).toBe('ok');
		expect(db.read('c/1')).toEqual({ n: 2 });
		const b = db.batch();
		b.set(db.doc('c/2'), { n: 5 }).delete(db.doc('c/1'));
		await b.commit();
		expect(db.ids('c')).toEqual(['2']);
	});

	it('add() generates an id', async () => {
		const db = createFakeDb();
		const ref = await db.collection('c').add({ a: 1 });
		expect(ref.id).toHaveLength(10);
		expect(db.read(`c/${ref.id}`)).toEqual({ a: 1 });
	});
});
