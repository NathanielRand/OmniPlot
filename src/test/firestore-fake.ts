// In-memory stand-in for the slice of the Firestore Admin SDK the server code
// uses, so route and server-module tests can run real logic against real-looking
// data without touching Firebase. NOT part of the app bundle (src/test is
// excluded from coverage and only imported by *.test.ts).
//
//   const db = createFakeDb({ 'users/u1': { tier: 'free' } });
//   vi.mock('firebase-admin/firestore', async () => (await import('../../test/firestore-fake')).firestoreModule);
//   vi.mock('$lib/server/firebase-admin', async () => (await import('...')).adminModule(() => db));

type Data = Record<string, any>;

// ── Field values ──────────────────────────────────────────────────────────
class Sentinel { constructor(public kind: string, public arg?: any) {} }

export class Timestamp {
	constructor(public seconds: number, public nanoseconds = 0) {}
	static now() { return Timestamp.fromMillis(Date.now()); }
	static fromMillis(ms: number) { return new Timestamp(Math.floor(ms / 1000), (ms % 1000) * 1e6); }
	static fromDate(d: Date) { return Timestamp.fromMillis(d.getTime()); }
	toMillis() { return this.seconds * 1000 + Math.floor(this.nanoseconds / 1e6); }
	toDate() { return new Date(this.toMillis()); }
}

export const FieldValue = {
	serverTimestamp: () => new Sentinel('ts'),
	increment: (n: number) => new Sentinel('inc', n),
	arrayUnion: (...v: any[]) => new Sentinel('union', v),
	arrayRemove: (...v: any[]) => new Sentinel('remove', v),
	delete: () => new Sentinel('delete'),
};

/** What `vi.mock('firebase-admin/firestore', …)` should return. */
export const firestoreModule = { FieldValue, Timestamp, getFirestore: () => { throw new Error('use createFakeDb'); } };

/** What `vi.mock('$lib/server/firebase-admin', …)` should return. */
export function adminModule(getDb: () => FakeDb, extras: Data = {}) {
	return {
		getAdminDb: () => getDb(),
		getAdminAuth: () => ({}),
		getAdminBucket: () => ({}),
		verifyIdToken: async () => null,
		...extras,
	};
}

const isPlain = (v: any) => v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof Timestamp) && !(v instanceof Sentinel);

function clone<T>(v: T): T {
	if (Array.isArray(v)) return v.map(clone) as any;
	if (v instanceof Date) return new Date(v.getTime()) as any;
	if (v instanceof Timestamp) return v;
	if (isPlain(v)) return Object.fromEntries(Object.entries(v as Data).map(([k, x]) => [k, clone(x)])) as any;
	return v;
}

function applyValue(prev: any, v: any): any {
	if (!(v instanceof Sentinel)) return isPlain(v) ? applyMap(undefined, v) : clone(v);
	switch (v.kind) {
		case 'ts': return Timestamp.now();
		case 'inc': return (typeof prev === 'number' ? prev : 0) + v.arg;
		case 'union': return [...(Array.isArray(prev) ? prev : []), ...v.arg.filter((x: any) => !(Array.isArray(prev) ? prev : []).some((p: any) => JSON.stringify(p) === JSON.stringify(x)))];
		case 'remove': return (Array.isArray(prev) ? prev : []).filter((p: any) => !v.arg.some((x: any) => JSON.stringify(p) === JSON.stringify(x)));
		default: return undefined;
	}
}

/** Resolve sentinels inside a map write against the previous value (no merge of siblings). */
function applyMap(prev: Data | undefined, next: Data): Data {
	const out: Data = {};
	for (const [k, v] of Object.entries(next)) {
		if (v instanceof Sentinel && v.kind === 'delete') continue;
		const r = isPlain(v) ? applyMap(prev?.[k], v) : applyValue(prev?.[k], v);
		if (r !== undefined) out[k] = r;
	}
	return out;
}

function deepMerge(prev: Data, next: Data): Data {
	const out: Data = { ...prev };
	for (const [k, v] of Object.entries(next)) {
		if (v instanceof Sentinel && v.kind === 'delete') { delete out[k]; continue; }
		if (isPlain(v)) out[k] = deepMerge(isPlain(prev[k]) ? prev[k] : {}, v);
		else { const r = applyValue(prev[k], v); if (r !== undefined) out[k] = r; else delete out[k]; }
	}
	return out;
}

function getPath(obj: Data, path: string): any {
	return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function setPath(obj: Data, path: string, value: any) {
	const keys = path.split('.');
	let o = obj;
	for (const k of keys.slice(0, -1)) { if (!isPlain(o[k])) o[k] = {}; o = o[k]; }
	const last = keys[keys.length - 1];
	if (value === undefined) delete o[last]; else o[last] = value;
}

// ── Refs ──────────────────────────────────────────────────────────────────
export class FakeDb {
	store = new Map<string, Data>();
	constructor(seed: Record<string, Data> = {}) { for (const [p, d] of Object.entries(seed)) this.store.set(p, clone(d)); }

	doc(path: string) { return new DocRef(this, path); }
	collection(path: string) { return new CollectionRef(this, path); }
	collectionGroup(id: string) { return new Query(this, null, [], [], undefined, id); }
	async getAll(...refs: DocRef[]) { return Promise.all(refs.map((r) => r.get())); }
	batch() {
		const ops: (() => Promise<unknown>)[] = [];
		const b = {
			set: (r: DocRef, d: Data, o?: any) => { ops.push(() => r.set(d, o)); return b; },
			update: (r: DocRef, d: Data) => { ops.push(() => r.update(d)); return b; },
			create: (r: DocRef, d: Data) => { ops.push(() => r.create(d)); return b; },
			delete: (r: DocRef) => { ops.push(() => r.delete()); return b; },
			commit: async () => { for (const o of ops) await o(); },
		};
		return b;
	}
	async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
		const writes: (() => Promise<unknown>)[] = [];
		const tx = {
			get: (x: DocRef | Query) => x.get(),
			set: (r: DocRef, d: Data, o?: any) => { writes.push(() => r.set(d, o)); return tx; },
			update: (r: DocRef, d: Data) => { writes.push(() => r.update(d)); return tx; },
			create: (r: DocRef, d: Data) => { writes.push(() => r.create(d)); return tx; },
			delete: (r: DocRef) => { writes.push(() => r.delete()); return tx; },
		};
		const result = await fn(tx);
		for (const w of writes) await w();
		return result;
	}
	/** Test helper: plain data at a path, or undefined. */
	read(path: string): Data | undefined { return this.store.get(path); }
	/** Test helper: all paths directly inside a collection. */
	ids(collection: string): string[] {
		return [...this.store.keys()].filter((p) => p.startsWith(collection + '/') && !p.slice(collection.length + 1).includes('/')).map((p) => p.split('/').pop()!);
	}
}

class Snap {
	constructor(public ref: DocRef, private _d: Data | undefined) {}
	get exists() { return this._d !== undefined; }
	get id() { return this.ref.id; }
	data() { return this._d === undefined ? undefined : clone(this._d); }
	get(field: string) { return this._d === undefined ? undefined : getPath(this._d, field); }
}

export class DocRef {
	constructor(public db: FakeDb, public path: string) {}
	get id() { return this.path.split('/').pop()!; }
	get parent() { return new CollectionRef(this.db, this.path.split('/').slice(0, -1).join('/')); }
	collection(name: string) { return new CollectionRef(this.db, `${this.path}/${name}`); }
	async get() { return new Snap(this, this.db.store.get(this.path)); }
	async set(data: Data, opts?: { merge?: boolean }) {
		const prev = this.db.store.get(this.path);
		this.db.store.set(this.path, opts?.merge && prev ? deepMerge(prev, data) : applyMap(undefined, data));
	}
	async create(data: Data) {
		if (this.db.store.has(this.path)) throw Object.assign(new Error('ALREADY_EXISTS: Document already exists'), { code: 6 });
		this.db.store.set(this.path, applyMap(undefined, data));
	}
	async update(data: Data) {
		const prev = this.db.store.get(this.path);
		if (!prev) throw Object.assign(new Error(`NOT_FOUND: No document to update: ${this.path}`), { code: 5 });
		const next = clone(prev);
		for (const [k, v] of Object.entries(data)) {
			if (v instanceof Sentinel && v.kind === 'delete') setPath(next, k, undefined);
			else setPath(next, k, isPlain(v) ? applyMap(getPath(next, k), v) : applyValue(getPath(next, k), v));
		}
		this.db.store.set(this.path, next);
	}
	async delete() { this.db.store.delete(this.path); }
	onSnapshot() { return () => {}; }
}

type Filter = [string, string, any];

export class Query {
	constructor(
		public db: FakeDb, public collPath: string | null, private filters: Filter[], private orders: [string, 'asc' | 'desc'][],
		private _limit?: number, private group?: string, private _offset = 0,
	) {}
	where(f: string, op: string, v: any) { return new Query(this.db, this.collPath, [...this.filters, [f, op, v]], this.orders, this._limit, this.group, this._offset); }
	orderBy(f: string, dir: 'asc' | 'desc' = 'asc') { return new Query(this.db, this.collPath, this.filters, [...this.orders, [f, dir]], this._limit, this.group, this._offset); }
	limit(n: number) { return new Query(this.db, this.collPath, this.filters, this.orders, n, this.group, this._offset); }
	offset(n: number) { return new Query(this.db, this.collPath, this.filters, this.orders, this._limit, this.group, n); }
	select() { return this; }

	private matches(path: string, d: Data) {
		return this.filters.every(([f, op, v]) => {
			const x = f === '__name__' ? path.split('/').pop() : getPath(d, f);
			const n = (x: any) => (x instanceof Timestamp ? x.toMillis() : x instanceof Date ? x.getTime() : x);
			const cmp = (a: any, b: any) => (n(a) < n(b) ? -1 : n(a) > n(b) ? 1 : 0);
			switch (op) {
				case '==': return JSON.stringify(x) === JSON.stringify(v) || x === v;
				case '!=': return x !== v;
				case '<': return x != null && cmp(x, v) < 0;
				case '<=': return x != null && cmp(x, v) <= 0;
				case '>': return x != null && cmp(x, v) > 0;
				case '>=': return x != null && cmp(x, v) >= 0;
				case 'in': return (v as any[]).includes(x);
				case 'not-in': return !(v as any[]).includes(x);
				case 'array-contains': return Array.isArray(x) && x.includes(v);
				case 'array-contains-any': return Array.isArray(x) && x.some((y) => (v as any[]).includes(y));
				default: throw new Error(`fake firestore: unsupported operator ${op}`);
			}
		});
	}

	async get() {
		let rows = [...this.db.store.entries()].filter(([p]) => {
			if (this.group) { const parts = p.split('/'); return parts.length % 2 === 0 && parts[parts.length - 2] === this.group; }
			return p.startsWith(this.collPath + '/') && !p.slice(this.collPath!.length + 1).includes('/');
		}).filter(([p, d]) => this.matches(p, d));
		for (const [f, dir] of [...this.orders].reverse()) {
			rows.sort(([, a], [, b]) => {
				const av = getPath(a, f), bv = getPath(b, f);
				const n = (x: any) => (x instanceof Timestamp ? x.toMillis() : x instanceof Date ? x.getTime() : x);
				const r = n(av) < n(bv) ? -1 : n(av) > n(bv) ? 1 : 0;
				return dir === 'desc' ? -r : r;
			});
		}
		rows = rows.slice(this._offset, this._limit != null ? this._offset + this._limit : undefined);
		const docs = rows.map(([p, d]) => new Snap(new DocRef(this.db, p), d));
		return { docs, size: docs.length, empty: docs.length === 0, forEach: (fn: (s: Snap) => void) => docs.forEach(fn) };
	}
	count() { return { get: async () => ({ data: () => ({ count: (undefined as any) }) }) }; }
	onSnapshot() { return () => {}; }
}

export class CollectionRef extends Query {
	constructor(db: FakeDb, public path: string) { super(db, path, [], []); }
	doc(id?: string) { return new DocRef(this.db, `${this.path}/${id ?? Math.random().toString(36).slice(2, 12)}`); }
	async add(data: Data) { const ref = this.doc(); await ref.set(data); return ref; }
	get id() { return this.path.split('/').pop()!; }
	/** The document that owns this sub-collection, or null for a top-level collection. */
	get parent(): DocRef | null { const p = this.path.split('/'); return p.length > 1 ? new DocRef(this.db, p.slice(0, -1).join('/')) : null; }
}

export const createFakeDb = (seed: Record<string, Data> = {}) => new FakeDb(seed);

// ── Request helpers for route tests ──────────────────────────────────────
export function jsonRequest(method: string, body?: unknown, headers: Record<string, string> = {}, url = 'http://localhost/api/x') {
	return new Request(url, {
		method,
		headers: { 'content-type': 'application/json', authorization: 'Bearer test-token', ...headers },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}
