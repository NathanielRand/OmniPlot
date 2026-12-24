// ─────────────────────────────────────────────
// OmniPlot — FIRESTORE HELPERS
// ─────────────────────────────────────────────
import { sanitizeNotificationPrefs } from "$lib/billing-notices";
import { resolveProjectType } from "$lib/utils/patternType";
import {
	collection,
	doc,
	getDoc,
	getDocs,
	setDoc,
	updateDoc,
	deleteDoc,
	writeBatch,
	query,
	where,
	orderBy,
	limit,
	onSnapshot,
	serverTimestamp,
	deleteField,
	increment,
	Timestamp,
	type DocumentData,
	type QueryConstraint,
	type Unsubscribe,
} from "firebase/firestore";
import { ref as storageRef, deleteObject } from "firebase/storage";
import { db, auth, storage } from "./client";
import { sizeError } from "$lib/utils/patternSize";
import { pathStats } from "$lib/utils/pathStats";
import { cleanGenerations, targetId } from "$lib/utils/vehicleCatalog";
import type {
	UserProfile,
	Vehicle,
	Pattern,
	CutJob,
	AdminStats,
	VehicleEntry,
	VehicleMedia,
	Generation,
	PatternRequest,
	DemandRecord,
	ProjectType,
	RequestStatus,
	Shop,
	ShopMember,
	ShopInvite,
	ShopRole,
	Organization,
	OrgMember,
	Group,
	GroupMember,
	PlotterDevice,
	InsightPost,
	PlotterErrorReport,
	UserPattern,
	PatternAdjustmentRequest,
} from "$lib/types";

// ─── Collection refs ──────────────────────────
export const Collections = {
	USERS: "users",
	VEHICLES: "vehicles",
	PATTERNS: "patterns",
	REQUESTS: "requests",
	DEMAND: "demand",
	USER_VOTES: "userVotes",
	DEMAND_PRIVATE: "demandPrivate",
	JOBS: "jobs",
	STATS: "stats",
	PLOTTERS: "plotters",
	SHOPS: "shops",
	SHOP_INVITES: "shopInvites",
	ORGS: "orgs",
	INSIGHTS: "insights",
	PLOTTER_ERRORS: "plotterErrors",
	USER_PATTERNS: "userPatterns",
	PATTERN_ADJUSTMENTS: "patternAdjustments",
	VEHICLE_MEDIA: "vehicleMedia",
} as const;

// ─── Authenticated server-route helper ────────
// Shop/org mutations went through direct client Firestore writes, gated
// only by security rules that can't express escalation/last-owner/seat
// invariants. Those mutations now go through Admin-SDK server routes;
// this is the shared fetch wrapper for calling them.
async function authedFetch(path: string, init: RequestInit = {}): Promise<Response> {
	const token = await auth.currentUser?.getIdToken();
	const res = await fetch(path, {
		...init,
		headers: {
			"Content-Type": "application/json",
			...(token ? { Authorization: `Bearer ${token}` } : {}),
			...(init.headers ?? {}),
		},
	});
	if (!res.ok) {
		const body = await res.json().catch(() => ({}));
		throw new Error(body.error ?? "Request failed");
	}
	return res;
}

// ─── Converters ───────────────────────────────
function fromTimestamp(val: unknown): Date {
	if (val instanceof Timestamp) return val.toDate();
	if (val instanceof Date) return val;
	// Server routes serialize dates as ISO strings over JSON.
	if (typeof val === "string") {
		const d = new Date(val);
		if (!Number.isNaN(d.getTime())) return d;
	}
	return new Date();
}

export function toUserProfile(id: string, data: DocumentData): UserProfile {
	return {
		uid: id,
		email: data.email ?? "",
		billingEmail: data.billingEmail ?? data.email ?? null,
		displayName: data.displayName ?? "",
		photoURL: data.photoURL ?? null,
		phone: data.phone ?? null,
		tier: data.tier ?? "free",
		status: data.status === "suspended" ? "suspended" : "active",
		createdAt: fromTimestamp(data.createdAt),
		updatedAt: fromTimestamp(data.updatedAt),
		usage: {
			cutCount: data.usage?.cutCount ?? 0,
			lastCutAt: data.usage?.lastCutAt
				? fromTimestamp(data.usage.lastCutAt)
				: null,
			monthlyCount: data.usage?.monthlyCount ?? 0,
			monthResetAt: fromTimestamp(data.usage?.monthResetAt),
			dailyCount: data.usage?.dailyCount ?? 0,
			dayResetAt: data.usage?.dayResetAt
				? fromTimestamp(data.usage.dayResetAt)
				: null,
		},
		subscription: {
			stripeCustomerId:     data.subscription?.stripeCustomerId     ?? null,
			stripePriceId:        data.subscription?.stripePriceId        ?? null,
			stripeSubscriptionId: data.subscription?.stripeSubscriptionId ?? null,
			status:               data.subscription?.status               ?? null,
			pausedCollection:     data.subscription?.pausedCollection     ?? false,
			cancelAtPeriodEnd:    data.subscription?.cancelAtPeriodEnd    ?? false,
			currentPeriodEnd: data.subscription?.currentPeriodEnd
				? fromTimestamp(data.subscription.currentPeriodEnd)
				: null,
			trialEnd: data.subscription?.trialEnd
				? fromTimestamp(data.subscription.trialEnd)
				: null,
		},
		preferences: {
			theme: data.preferences?.theme ?? "dark",
			defaultPlotter: data.preferences?.defaultPlotter ?? null,
			defaultMaterial: data.preferences?.defaultMaterial ?? null,
			units: data.preferences?.units ?? "inches",
			autoNest: data.preferences?.autoNest ?? true,
		},
		notificationPrefs: sanitizeNotificationPrefs(data.notificationPrefs),
		activeSessionId: data.activeSessionId ?? null,
		shopId: data.shopId ?? null,
		shopRole: data.shopRole ?? null,
	};
}

export function toVehicle(id: string, data: DocumentData): Vehicle {
	return {
		id,
		projectType: data.projectType ?? "vehicle",
		make: data.make,
		model: data.model,
		year: data.year,
		variant: data.variant,
		bodyStyle: data.bodyStyle,
		address: data.address,
		propertyLabel: data.propertyLabel,
		patternCount: data.patternCount ?? 0,
		thumbnailUrl: data.thumbnailUrl,
		createdAt: fromTimestamp(data.createdAt),
		updatedAt: fromTimestamp(data.updatedAt),
		isPublished: data.isPublished ?? true,
		tags: data.tags ?? [],
	};
}

export function toPattern(id: string, data: DocumentData): Pattern {
	return {
		id,
		vehicleId: data.vehicleId ?? "",
		projectType: data.projectType ?? "vehicle",
		category: data.category ?? "ppf",
		zone: data.zone,
		customZoneLabel: data.customZoneLabel ?? undefined,
		name: data.name ?? "",
		coverage: data.coverage ?? "full",
		svgPath: data.svgPath ?? "",
		svgUrl: data.svgUrl,
		widthInches: data.widthInches ?? 0,
		heightInches: data.heightInches ?? 0,
		revision: data.revision ?? "",
		notes: data.notes,
		isPublished: data.isPublished ?? true,
		sourcePatternId: data.sourcePatternId || undefined,
		createdAt: fromTimestamp(data.createdAt),
		updatedAt: fromTimestamp(data.updatedAt),
	};
}

// ─── User queries ─────────────────────────────
export async function getUserProfile(uid: string): Promise<UserProfile | null> {
	const snap = await getDoc(doc(db, Collections.USERS, uid));
	if (!snap.exists()) return null;
	return toUserProfile(snap.id, snap.data());
}

export async function createUserProfile(
	uid: string,
	data: Partial<UserProfile>,
): Promise<void> {
	await setDoc(doc(db, Collections.USERS, uid), {
		...data,
		// Default the receipt email to whatever email the auth provider gave us
		// (Google or magic-link); phone-only signups start with none until the user adds one.
		billingEmail: data.billingEmail ?? data.email ?? null,
		createdAt: serverTimestamp(),
		updatedAt: serverTimestamp(),
		tier: "free",
		usage: {
			cutCount: 0,
			lastCutAt: null,
			monthlyCount: 0,
			monthResetAt: serverTimestamp(),
			dailyCount: 0,
			dayResetAt: null,
		},
		subscription: {
			stripeCustomerId: null,
			stripePriceId: null,
			status: null,
			currentPeriodEnd: null,
			trialEnd: null,
		},
		preferences: {
			theme: "dark",
			defaultPlotter: null,
			defaultMaterial: null,
			units: "inches",
			autoNest: true,
		},
		shopId: null,
		shopRole: null,
	});
}

export async function updateUserProfile(
	uid: string,
	data: Partial<UserProfile>,
): Promise<void> {
	await updateDoc(doc(db, Collections.USERS, uid), {
		...data,
		updatedAt: serverTimestamp(),
	});
}

export function subscribeToUser(
	uid: string,
	callback: (user: UserProfile | null) => void,
) {
	return onSnapshot(doc(db, Collections.USERS, uid), (snap) => {
		callback(snap.exists() ? toUserProfile(snap.id, snap.data()) : null);
	});
}

// ─── Vehicle queries ──────────────────────────
export async function getVehicles(
	constraints: QueryConstraint[] = [],
): Promise<Vehicle[]> {
	const q = query(collection(db, Collections.VEHICLES), ...constraints);
	const snap = await getDocs(q);
	return snap.docs.map((d) => toVehicle(d.id, d.data()));
}

export async function searchVehicles(term: string): Promise<Vehicle[]> {
	// Basic: get all published, filter client-side (for MVP)
	// Production: use Algolia or Typesense
	const q = query(
		collection(db, Collections.VEHICLES),
		where("isPublished", "==", true),
		orderBy("make"),
		limit(100),
	);
	const snap = await getDocs(q);
	const all = snap.docs.map((d) => toVehicle(d.id, d.data()));
	const lower = term.toLowerCase();
	return all.filter(
		(v) =>
			(v.make ?? "").toLowerCase().includes(lower) ||
			(v.model ?? "").toLowerCase().includes(lower) ||
			String(v.year ?? "").includes(lower) ||
			(v.propertyLabel ?? "").toLowerCase().includes(lower),
	);
}

// ─── Pattern queries ──────────────────────────
export async function getPatternsByVehicle(
	vehicleId: string,
): Promise<Pattern[]> {
	const q = query(
		collection(db, Collections.PATTERNS),
		where("vehicleId", "==", vehicleId),
		where("isPublished", "==", true),
		orderBy("zone"),
	);
	const snap = await getDocs(q);
	return snap.docs.map((d) => toPattern(d.id, d.data()));
}

// ─── Job queries ──────────────────────────────
// Reconstructed records (scripts/backfill-reconstructed-cuts.mjs) stand in
// for cuts whose details were lost in 2026 — they keep admin history right
// but have nothing useful to show the customer.
function userVisibleJobs(docs: { id: string; data: () => DocumentData }[]): CutJob[] {
	return docs.filter((d) => !d.data().backfilled).map((d) => toCutJob(d.id, d.data()));
}

function toCutJob(id: string, data: DocumentData): CutJob {
	// Firestore returns Timestamp objects; coerce to JS Date so callers
	// that type CutJob.createdAt as Date don't crash at runtime.
	return {
		id,
		...data,
		createdAt:   data.createdAt?.toDate?.()   ?? data.createdAt   ?? new Date(),
		updatedAt:   data.updatedAt?.toDate?.()   ?? data.updatedAt   ?? new Date(),
		completedAt: data.completedAt?.toDate?.() ?? data.completedAt ?? null,
	} as CutJob;
}

// Newest first, ordered by the server (jobs: userId ASC + createdAt DESC
// index). Without the orderBy, limit() returned an arbitrary slice for
// anyone with more jobs than the limit.
function userJobsQuery(uid: string, limitCount: number) {
	return query(
		collection(db, Collections.JOBS),
		where("userId", "==", uid),
		orderBy("createdAt", "desc"),
		limit(limitCount),
	);
}

export function subscribeUserJobs(
	uid: string,
	onNext: (jobs: CutJob[]) => void,
	limitCount = 100,
	onError?: (err: Error) => void,
): Unsubscribe {
	return onSnapshot(
		userJobsQuery(uid, limitCount),
		(snap) => onNext(userVisibleJobs(snap.docs)),
		(err) => onError?.(err),
	);
}

export async function getUserJobs(uid: string, limitCount = 100): Promise<CutJob[]> {
	const snap = await getDocs(userJobsQuery(uid, limitCount));
	return userVisibleJobs(snap.docs);
}

// Cut jobs and usage counters are written only by the server — see
// $lib/firebase/cuts (client) and $lib/server/cuts.

// ─── Admin queries ────────────────────────────
export async function getAllUsers(limitCount = 50): Promise<UserProfile[]> {
	const q = query(
		collection(db, Collections.USERS),
		orderBy("createdAt", "desc"),
		limit(limitCount),
	);
	const snap = await getDocs(q);
	return snap.docs.map((d) => toUserProfile(d.id, d.data()));
}

// ─── Session management ───────────────────────
export async function writeSessionId(uid: string, sessionId: string): Promise<void> {
	await updateDoc(doc(db, Collections.USERS, uid), {
		activeSessionId: sessionId,
		updatedAt: serverTimestamp(),
	});
}

// ─── VehicleEntry converters ──────────────────
export function toVehicleEntry(id: string, data: DocumentData): VehicleEntry {
	return {
		id,
		projectType: data.projectType ?? "vehicle",
		make: data.make,
		model: data.model,
		trim: data.trim || undefined,
		year: data.year,
		bodyStyle: data.bodyStyle,
		address: data.address,
		propertyLabel: data.propertyLabel,
		tags: data.tags ?? [],
		popular: data.popular ?? false,
		contributedBy: data.contributedBy || undefined,
		status: data.status ?? "draft",
		updatedAt:
			data.updatedAt instanceof Timestamp
				? data.updatedAt.toDate().toISOString().split("T")[0]
				: (data.updatedAt ?? ""),
	};
}

export function toPatternRequest(id: string, data: DocumentData): PatternRequest {
	return {
		id,
		vehicle: data.vehicle ?? "",
		projectType: data.projectType ?? "vehicle",
		make: data.make ?? "",
		model: data.model ?? "",
		year: data.year ?? 0,
		notes: data.notes ?? "",
		votes: data.votes ?? 0,
		status: data.status ?? "queued",
		requestedBy: data.requestedBy ?? undefined,
		requestedAt:
			data.requestedAt instanceof Timestamp
				? data.requestedAt.toDate().toISOString().split("T")[0]
				: (data.requestedAt ?? ""),
	};
}

// ─── Real-time subscriptions ──────────────────
export function subscribeVehicles(
	onNext: (entries: VehicleEntry[]) => void,
	onError?: (err: Error) => void,
): Unsubscribe {
	return onSnapshot(
		collection(db, Collections.VEHICLES),
		(snap) => onNext(snap.docs.map((d) => toVehicleEntry(d.id, d.data()))),
		onError,
	);
}

export function subscribePatterns(
	onNext: (patterns: Pattern[]) => void,
	onError?: (err: Error) => void,
): Unsubscribe {
	return onSnapshot(
		collection(db, Collections.PATTERNS),
		(snap) => onNext(snap.docs.map((d) => toPattern(d.id, d.data()))),
		onError,
	);
}

export function toDemandRecord(id: string, data: DocumentData): DemandRecord {
	const legacyVotes = data.legacyVotes ?? 0;
	const voters = data.voters ?? 0;
	return {
		...toPatternRequest(id, data),
		year: 0,
		votes: data.votes ?? voters + legacyVotes,
		voters,
		legacyVotes,
		anyVotes: data.anyVotes ?? 0,
		yearVotes: data.yearVotes ?? {},
	};
}

/** Requests and votes, one record per make/model. Replaces the old free-text list. */
export function subscribeRequests(
	onNext: (requests: DemandRecord[]) => void,
	onError?: (err: Error) => void,
): Unsubscribe {
	return onSnapshot(
		collection(db, Collections.DEMAND),
		(snap) => onNext(snap.docs.map((d) => toDemandRecord(d.id, d.data()))),
		onError,
	);
}

/** Admin only: who asked and what they wrote, per demand record (kept off the public record). */
export function subscribeDemandPrivate(
	onNext: (meta: Record<string, { notes: string; requestedBy?: string }>) => void,
	onError?: (err: Error) => void,
): Unsubscribe {
	return onSnapshot(
		collection(db, Collections.DEMAND_PRIVATE),
		(snap) => onNext(Object.fromEntries(snap.docs.map((d) => [d.id, { notes: d.data().notes ?? "", requestedBy: d.data().requestedBy ?? undefined }]))),
		onError,
	);
}

/** The signed-in user's own votes: { [demandId]: { any, years } }. */
export function subscribeMyVotes(
	uid: string,
	onNext: (votes: Record<string, { any: boolean; years: number[] }>) => void,
	onError?: (err: Error) => void,
): Unsubscribe {
	return onSnapshot(doc(db, Collections.USER_VOTES, uid), (snap) => onNext(snap.data()?.votes ?? {}), onError);
}

export interface VoteTarget { projectType: ProjectType; make?: string; model: string; year?: number; notes?: string }

/** Add (or with on=false, withdraw) my vote. Server-side: one vote per person, one record per make/model. */
export async function sendVote(t: VoteTarget, on = true): Promise<void> {
	await authedFetch("/api/demand", { method: on ? "POST" : "DELETE", body: JSON.stringify(t) });
}

/** Admin: move a demand record along. */
export async function setDemandStatus(id: string, status: RequestStatus): Promise<void> {
	await authedFetch("/api/admin/demand", { method: "PATCH", body: JSON.stringify({ id, status }) });
}

export interface DemandMergePreview { groups: { id: string; title: string; requests: number; votes: number; years: number[] }[]; unmergeable: number }
export const previewDemandMerge = async (): Promise<DemandMergePreview> => (await authedFetch("/api/admin/demand")).json();
export const runDemandMerge = async (): Promise<{ merged: number; groups: number }> => (await authedFetch("/api/admin/demand", { method: "POST" })).json();

// ─── Vehicle media (logos + imagery for the vehicle browser) ──
/** A stored focus point, or undefined unless both coordinates are numbers in 0–100. */
function cleanFocus(raw: unknown): { x: number; y: number } | undefined {
	const f = raw as { x?: unknown; y?: unknown } | null | undefined;
	const x = Number(f?.x), y = Number(f?.y);
	return f && Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 100 && y >= 0 && y <= 100 ? { x, y } : undefined;
}

export function subscribeVehicleMedia(
	onNext: (media: VehicleMedia[]) => void,
	onError?: (err: Error) => void,
): Unsubscribe {
	return onSnapshot(
		collection(db, Collections.VEHICLE_MEDIA),
		(snap) =>
			onNext(
				snap.docs.map((d) => {
					const x = d.data();
					return {
						id: d.id,
						kind: x.kind ?? "make",
						make: x.make ?? "",
						model: x.model || undefined,
						trim: x.trim || undefined,
						generation: x.generation || undefined,
						year: x.year || undefined,
						logoUrl: x.logoUrl || undefined,
						imageUrl: x.imageUrl || undefined,
						imageFocus: cleanFocus(x.imageFocus),
						projectType: x.projectType || undefined,
						label: x.label || undefined,
						logoPath: x.logoPath || undefined,
						imagePath: x.imagePath || undefined,
						logoHash: x.logoHash || undefined,
						imageHash: x.imageHash || undefined,
						generations: cleanGenerations(x.generations),
					} satisfies VehicleMedia;
				}),
			),
		onError,
	);
}

// ─── VehicleEntry CRUD ────────────────────────
/** The Firestore fields of a catalog subject — one builder for single and batched writes. */
function vehicleDocData(v: VehicleEntry): Record<string, unknown> {
	return {
		projectType: v.projectType ?? "vehicle",
		make: v.make ?? null,
		model: v.model ?? null,
		trim: v.trim ?? null,
		year: v.year ?? null,
		bodyStyle: v.bodyStyle ?? null,
		address: v.address ?? null,
		propertyLabel: v.propertyLabel ?? null,
		tags: v.tags,
		popular: v.popular ?? false,
		status: v.status,
		updatedAt: v.updatedAt,
		...(v.contributedBy ? { contributedBy: v.contributedBy } : {}),
	};
}

export async function setVehicleDoc(v: VehicleEntry): Promise<void> {
	await setDoc(doc(db, Collections.VEHICLES, v.id), vehicleDocData(v), { merge: true });
}

// updateDoc rejects `undefined` — a cleared optional field (a subject's make
// after switching it to residential, a pattern's notes) becomes deleteField().
function withDeletes(patch: object): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(patch)) out[k] = v === undefined ? deleteField() : v;
	return out;
}

export async function updateVehicleDoc(
	id: string,
	patch: Partial<VehicleEntry>,
): Promise<void> {
	await updateDoc(doc(db, Collections.VEHICLES, id), withDeletes(patch));
}

/** The Firestore fields of a media doc — one builder for every write, so nothing is dropped or left undefined. */
function mediaDocData(d: VehicleMedia): Record<string, unknown> {
	const out: Record<string, unknown> = { kind: d.kind, make: d.make };
	for (const k of ["model", "trim", "generation", "year", "projectType", "label", "logoUrl", "imageUrl", "logoPath", "imagePath", "logoHash", "imageHash"] as const) {
		if (d[k] !== undefined && d[k] !== "") out[k] = d[k];
	}
	if (d.generations?.length) out.generations = cleanGenerations(d.generations);
	if (d.imageFocus) out.imageFocus = d.imageFocus;
	return out;
}

export interface LayerCommit {
	/** Media docs to write (a rename's new ids, or in-place updates). Written first. */
	mediaSets?: VehicleMedia[];
	vehicleUpdates?: { id: string; patch: Partial<VehicleEntry> }[];
	/** Subjects to delete, each with its patterns so a chunk never strands one without the other. */
	deleteGroups?: { subjectId: string; patternIds: string[] }[];
	userPatterns?: { id: string; patch: Partial<UserPattern> }[];
	/** Media docs whose `generations` list to drop (doc stays). */
	mediaClearGenerations?: string[];
	mediaDeletes?: string[];
	/** Uploaded files behind deleted media docs. Best effort — never fails the change. */
	storagePaths?: string[];
}

const CHUNK = 400;
const chunks = <T>(xs: T[], n = CHUNK): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

/**
 * Apply a layer change that can run past one batch (a whole make is hundreds of
 * documents). Ordered so a failure part-way is safe to run again: new media docs
 * first, then the entries, deletes next, the submitters' resets after every delete
 * has succeeded, and old media docs and files last. Returns how many batches ran.
 */
export async function commitLayerChange(c: LayerCommit): Promise<number> {
	const day = new Date().toISOString().split("T")[0];
	let n = 0;
	const run = async (fill: (b: ReturnType<typeof writeBatch>) => void) => { const b = writeBatch(db); fill(b); await b.commit(); n++; };

	for (const part of chunks(c.mediaSets ?? [])) {
		await run((b) => part.forEach((d) => b.set(doc(db, Collections.VEHICLE_MEDIA, d.id), { ...mediaDocData(d), updatedAt: serverTimestamp() })));
	}
	for (const part of chunks(c.vehicleUpdates ?? [])) {
		await run((b) => part.forEach((u) => b.update(doc(db, Collections.VEHICLES, u.id), { ...withDeletes(u.patch), updatedAt: day })));
	}
	// Pack whole subjects (the subject + its patterns) into batches.
	let pack: { subjectId: string; patternIds: string[] }[] = [], size = 0;
	const flush = async () => {
		if (!pack.length) return;
		const batchGroups = pack;
		pack = []; size = 0;
		await run((b) => batchGroups.forEach((g) => { g.patternIds.forEach((id) => b.delete(doc(db, Collections.PATTERNS, id))); b.delete(doc(db, Collections.VEHICLES, g.subjectId)); }));
	};
	for (const g of c.deleteGroups ?? []) {
		const ops = g.patternIds.length + 1;
		if (ops > CHUNK) throw new Error(`One subject has ${g.patternIds.length} patterns — too many to delete in one step.`);
		if (size + ops > CHUNK) await flush();
		pack.push(g); size += ops;
	}
	await flush();
	for (const part of chunks(c.userPatterns ?? [])) {
		await run((b) => part.forEach((u) => b.update(doc(db, Collections.USER_PATTERNS, u.id), { ...withDeletes(u.patch), updatedAt: serverTimestamp() })));
	}
	for (const part of chunks(c.mediaClearGenerations ?? [])) {
		await run((b) => part.forEach((id) => b.update(doc(db, Collections.VEHICLE_MEDIA, id), { generations: deleteField() })));
	}
	for (const part of chunks(c.mediaDeletes ?? [])) {
		await run((b) => part.forEach((id) => b.delete(doc(db, Collections.VEHICLE_MEDIA, id))));
	}
	for (const path of c.storagePaths ?? []) {
		try { await deleteObject(storageRef(storage, path)); } catch (e) { console.warn("[layer] could not delete file", path, e); }
	}
	return n;
}

/**
 * Admin: how one trim's years are grouped (the base, no-trim entries use the model's
 * own record). Lives on that trim's media doc, which the library and admin already
 * read. Merged, so it never touches the image; an empty list clears the grouping.
 */
export async function setGenerations(make: string, model: string, trim: string | undefined, generations: Generation[]): Promise<void> {
	const t = trim?.trim() || undefined;
	const id = targetId({ kind: t ? "trim" : "model", make, model, trim: t });
	await setDoc(
		doc(db, Collections.VEHICLE_MEDIA, id),
		{ kind: t ? "trim" : "model", make, model, trim: t ?? null, generations: cleanGenerations(generations), updatedAt: serverTimestamp() },
		{ merge: true },
	);
}

export async function deleteVehicleDoc(id: string): Promise<void> {
	await deleteDoc(doc(db, Collections.VEHICLES, id));
}

// ─── Pattern size guard ───────────────────────
// ⚠ PRECISION: last line of defence before anything is stored. A pattern's
// outline, width and height are always written together, and W × H must
// have exactly the outline's proportions (see $lib/utils/patternSize) — a
// stretched or squashed pattern can never be saved, from any code path.
function assertExactSize(
	p: { svgPath?: string; widthInches?: number; heightInches?: number },
	what: string,
): void {
	const touched = p.svgPath !== undefined || p.widthInches !== undefined || p.heightInches !== undefined;
	if (!touched) return;
	if (p.svgPath === undefined || p.widthInches === undefined || p.heightInches === undefined) {
		throw new Error(`${what}: outline, width and height must be saved together.`);
	}
	const err = sizeError({ widthInches: p.widthInches, heightInches: p.heightInches }, p.svgPath);
	if (err) throw new Error(`${what}: ${err}`);
}

// ─── Pattern CRUD ─────────────────────────────
/** The Firestore fields of a catalog pattern — one builder for single and batched writes. */
function patternDocData(p: Pattern): Record<string, unknown> {
	return {
		vehicleId: p.vehicleId,
		projectType: p.projectType ?? "vehicle",
		category: p.category,
		zone: p.zone,
		customZoneLabel: p.customZoneLabel ?? null,
		name: p.name,
		coverage: p.coverage,
		svgPath: p.svgPath,
		svgUrl: p.svgUrl ?? null,
		widthInches: p.widthInches,
		heightInches: p.heightInches,
		revision: p.revision,
		notes: p.notes ?? null,
		isPublished: p.isPublished,
		...(p.sourcePatternId ? { sourcePatternId: p.sourcePatternId } : {}),
		createdAt: p.createdAt instanceof Date ? Timestamp.fromDate(p.createdAt) : serverTimestamp(),
		updatedAt: serverTimestamp(),
	};
}

export async function setPatternDoc(p: Pattern): Promise<void> {
	assertExactSize(p, `Pattern "${p.name}"`);
	await setDoc(doc(db, Collections.PATTERNS, p.id), patternDocData(p), { merge: true });
}

export async function updatePatternDoc(
	id: string,
	patch: Partial<Pattern>,
): Promise<void> {
	assertExactSize(patch, "Pattern update");
	await updateDoc(doc(db, Collections.PATTERNS, id), {
		...withDeletes(patch),
		updatedAt: serverTimestamp(),
	});
}

export async function deletePatternDoc(id: string): Promise<void> {
	await deleteDoc(doc(db, Collections.PATTERNS, id));
}

// ─── User Patterns ────────────────────────────
function toUserPattern(id: string, data: DocumentData): UserPattern {
	return {
		id,
		ownerId:           data.ownerId          ?? "",
		submitToCommunity: data.submitToCommunity ?? false,
		isPublished:       data.isPublished       ?? false,
		status:            data.status            ?? "private",
		adminNotes:        data.adminNotes,
		rejectionReason:   data.rejectionReason || undefined,
		// Without these, every residential/commercial/custom upload read back
		// as a vehicle pattern everywhere it was shown.
		projectType:       resolveProjectType(data.projectType, data.make),
		patternName:       data.patternName  || undefined,
		address:           data.address      || undefined,
		propertyLabel:     data.propertyLabel || undefined,
		vehicleId:         data.vehicleId,
		make:              data.make                                          ?? "",
		// Older docs stored a single `trim` string.
		trims:             Array.isArray(data.trims) ? data.trims.filter(Boolean)
		                   : data.trim ? [data.trim as string] : undefined,
		models:            Array.isArray(data.models) ? data.models
		                   : data.model ? [data.model as string] : [],
		years:             Array.isArray(data.years) ? data.years
		                   : data.year ? [String(data.year)] : [],
		bodyStyle:         data.bodyStyle         ?? "sedan",
		category:          data.category          ?? "ppf",
		zones:             Array.isArray(data.zones) ? data.zones
		                   : data.zone ? [data.zone as string] : [],
		customZoneLabels:  Array.isArray(data.customZoneLabels) ? data.customZoneLabels : undefined,
		name:              data.name              ?? "",
		coverage:          data.coverage          ?? "full",
		widthInches:       data.widthInches       ?? 0,
		heightInches:      data.heightInches      ?? 0,
		svgPath:           data.svgPath           ?? "",
		notes:             data.notes,
		source:            data.source,
		batchId:           data.batchId,
		tierAtUpload:      data.tierAtUpload,
		geometry:          data.geometry,
		editCount:         data.editCount,
		createdAt:         fromTimestamp(data.createdAt),
		updatedAt:         fromTimestamp(data.updatedAt),
	};
}

export async function addUserPattern(
	data: Omit<UserPattern, "id" | "createdAt" | "updatedAt" | "status" | "isPublished" | "geometry" | "editCount">,
): Promise<string> {
	assertExactSize(data, `Pattern "${data.name}"`);
	const ref = doc(collection(db, Collections.USER_PATTERNS));
	const { vehicleId, notes, adminNotes, patternName, address, propertyLabel, source, batchId, tierAtUpload, ...rest } = data;
	// setDoc throws on ANY undefined value (e.g. customZoneLabels for a non-custom
	// zone, or an unset make/projectType) — drop them rather than fixing each caller.
	const defined = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
	await setDoc(ref, {
		...defined,
		...(vehicleId     ? { vehicleId }     : {}),
		...(notes         ? { notes }         : {}),
		...(adminNotes    ? { adminNotes }    : {}),
		...(patternName   ? { patternName }   : {}),
		...(address       ? { address }       : {}),
		...(propertyLabel ? { propertyLabel } : {}),
		// Tracking for Admin → Uploads. setDoc rejects undefined values, so
		// the source's optional fields are dropped rather than written blank.
		...(source        ? { source: Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v !== "")) } : {}),
		...(batchId       ? { batchId }       : {}),
		...(tierAtUpload  ? { tierAtUpload }  : {}),
		geometry:  pathStats(data.svgPath),
		editCount: 0,
		isPublished: false,
		status: data.submitToCommunity ? "pending" : "private",
		createdAt: serverTimestamp(),
		updatedAt: serverTimestamp(),
	});
	return ref.id;
}

export async function getUserPatterns(ownerId: string): Promise<UserPattern[]> {
	const q = query(
		collection(db, Collections.USER_PATTERNS),
		where("ownerId", "==", ownerId),
	);
	const snap = await getDocs(q);
	return snap.docs
		.map((d) => toUserPattern(d.id, d.data()))
		.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

export async function getUserPatternById(id: string): Promise<UserPattern | null> {
	const snap = await getDoc(doc(db, Collections.USER_PATTERNS, id));
	return snap.exists() ? toUserPattern(snap.id, snap.data()) : null;
}

export async function updateUserPattern(
	id: string,
	patch: Partial<Pick<UserPattern,
		| "submitToCommunity" | "name" | "notes" | "svgPath"
		| "widthInches" | "heightInches" | "coverage"
		| "category" | "zones" | "customZoneLabels" | "make" | "models" | "trims" | "years" | "bodyStyle"
		| "projectType" | "patternName" | "address" | "propertyLabel"
	>>,
): Promise<void> {
	assertExactSize(patch, "Pattern update");
	const update: Record<string, unknown> = { ...patch, updatedAt: serverTimestamp() };
	if (patch.submitToCommunity !== undefined) {
		update.status = patch.submitToCommunity ? "pending" : "private";
	}
	// Anything beyond the community toggle is a content edit.
	if (Object.keys(patch).some((k) => k !== "submitToCommunity")) {
		update.editCount = increment(1);
		if (typeof patch.svgPath === "string") update.geometry = pathStats(patch.svgPath);
	}
	// Firebase v12 throws on undefined values in updateDoc — convert them to
	// deleteField() so optional fields (e.g. notes) are properly cleared.
	for (const key of Object.keys(update)) {
		if (update[key] === undefined) update[key] = deleteField();
	}
	await updateDoc(doc(db, Collections.USER_PATTERNS, id), update);
}

export async function deleteUserPattern(id: string): Promise<void> {
	await deleteDoc(doc(db, Collections.USER_PATTERNS, id));
}

export async function adminUpdateUserPattern(
	id: string,
	patch: Partial<UserPattern>,
): Promise<void> {
	assertExactSize(patch, "Submission update");
	await updateDoc(doc(db, Collections.USER_PATTERNS, id), {
		...withDeletes(patch),
		updatedAt: serverTimestamp(),
	});
}

export async function getSubmissions(): Promise<UserPattern[]> {
	const q = query(
		collection(db, Collections.USER_PATTERNS),
		where("submitToCommunity", "==", true),
	);
	const snap = await getDocs(q);
	return snap.docs
		.map((d) => toUserPattern(d.id, d.data()))
		.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

/**
 * Everything the admin review queue shows: patterns flagged for the community
 * AND anything already decided. Rejecting clears the flag, so the flag alone
 * would lose rejected submissions; status alone would miss older documents.
 */
export async function getReviewQueue(): Promise<UserPattern[]> {
	const col = collection(db, Collections.USER_PATTERNS);
	const [flagged, decided] = await Promise.all([
		getDocs(query(col, where("submitToCommunity", "==", true))),
		getDocs(query(col, where("status", "in", ["pending", "approved", "rejected"]))),
	]);
	const byId = new Map<string, UserPattern>();
	for (const d of [...flagged.docs, ...decided.docs]) byId.set(d.id, toUserPattern(d.id, d.data()));
	return [...byId.values()].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

/** One atomic catalog change: publishing, revoking and deleting never half-apply. */
export interface CatalogCommit {
	/** New subjects to create. */
	subjects?: VehicleEntry[];
	/** Existing subjects whose `updatedAt` to bump. */
	touchSubjectIds?: string[];
	/** New patterns to create. */
	patterns?: Pattern[];
	/** Field changes to existing patterns (e.g. publish / unpublish). */
	patternUpdates?: { id: string; patch: Partial<Pattern> }[];
	deletePatternIds?: string[];
	deleteSubjectIds?: string[];
	/** Submitters' own copies to update (approve, revoke, reset). */
	userPatterns?: { id: string; patch: Partial<UserPattern> }[];
}

const MAX_COMMIT_OPS = 500;

export async function commitCatalogChange(c: CatalogCommit): Promise<number> {
	const subjects = c.subjects ?? [];
	const patterns = c.patterns ?? [];
	const ops =
		subjects.length + (c.touchSubjectIds?.length ?? 0) + patterns.length + (c.patternUpdates?.length ?? 0) +
		(c.deletePatternIds?.length ?? 0) + (c.deleteSubjectIds?.length ?? 0) + (c.userPatterns?.length ?? 0);
	if (ops === 0) return 0;
	if (ops > MAX_COMMIT_OPS) throw new Error(`This change touches ${ops} documents; the limit is ${MAX_COMMIT_OPS}.`);
	// PRECISION: the same size guard as every other write path — a batch must not skip it.
	for (const p of patterns) assertExactSize(p, `Pattern "${p.name}"`);
	for (const u of c.patternUpdates ?? []) assertExactSize(u.patch, "Pattern update");
	for (const u of c.userPatterns ?? []) assertExactSize(u.patch, "Submission update");

	const day = new Date().toISOString().split("T")[0];
	const batch = writeBatch(db);
	for (const v of subjects) batch.set(doc(db, Collections.VEHICLES, v.id), vehicleDocData(v), { merge: true });
	for (const id of c.touchSubjectIds ?? []) batch.update(doc(db, Collections.VEHICLES, id), { updatedAt: day });
	for (const p of patterns) batch.set(doc(db, Collections.PATTERNS, p.id), patternDocData(p), { merge: true });
	for (const u of c.patternUpdates ?? []) {
		batch.update(doc(db, Collections.PATTERNS, u.id), { ...withDeletes(u.patch), updatedAt: serverTimestamp() });
	}
	for (const id of c.deletePatternIds ?? []) batch.delete(doc(db, Collections.PATTERNS, id));
	for (const id of c.deleteSubjectIds ?? []) batch.delete(doc(db, Collections.VEHICLES, id));
	for (const u of c.userPatterns ?? []) {
		batch.update(doc(db, Collections.USER_PATTERNS, u.id), { ...withDeletes(u.patch), updatedAt: serverTimestamp() });
	}
	await batch.commit();
	return ops;
}

export async function getAdjustmentRequests(): Promise<PatternAdjustmentRequest[]> {
	const q = query(collection(db, Collections.PATTERN_ADJUSTMENTS));
	const snap = await getDocs(q);
	return snap.docs
		.map((d) => ({
			id: d.id,
			patternId:   d.data().patternId   ?? "",
			requestedBy: d.data().requestedBy ?? "",
			notes:       d.data().notes       ?? "",
			status:      d.data().status      ?? "pending",
			adminResponse: d.data().adminResponse,
			createdAt:   fromTimestamp(d.data().createdAt),
		} as PatternAdjustmentRequest))
		.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

export async function resolveAdjustmentRequest(
	id: string,
	status: "approved" | "rejected",
	adminResponse?: string,
): Promise<void> {
	await updateDoc(doc(db, Collections.PATTERN_ADJUSTMENTS, id), {
		status,
		...(adminResponse ? { adminResponse } : {}),
	});
}

export async function addPatternAdjustmentRequest(
	data: Pick<PatternAdjustmentRequest, "patternId" | "requestedBy" | "notes">,
): Promise<void> {
	const ref = doc(collection(db, Collections.PATTERN_ADJUSTMENTS));
	await setDoc(ref, {
		...data,
		status: "pending",
		createdAt: serverTimestamp(),
	});
}

// ─── PatternRequest CRUD ──────────────────────
export async function setRequestDoc(r: PatternRequest): Promise<void> {
	await setDoc(doc(db, Collections.REQUESTS, r.id), {
		vehicle: r.vehicle,
		make: r.make,
		model: r.model,
		year: r.year,
		notes: r.notes,
		votes: r.votes,
		status: r.status,
		requestedAt: r.requestedAt,
		...(r.requestedBy ? { requestedBy: r.requestedBy } : {}),
		projectType: r.projectType ?? "vehicle",
	});
}

export async function updateRequestDoc(
	id: string,
	patch: Partial<PatternRequest>,
): Promise<void> {
	await updateDoc(doc(db, Collections.REQUESTS, id), patch);
}

// ─── Admin: seed the catalog into Firestore ───
// Create-only — docs that already exist are skipped, never overwritten, so
// running it again can't revert admin edits. Chunks writes into batches of
// 400 to stay under the 500-op Firestore limit.
export async function batchSeedData(
	vehicles: VehicleEntry[],
	patternsMap: Record<string, Pattern[]>,
	requests: PatternRequest[],
): Promise<{ created: number; skipped: number }> {
	const allPatterns = Object.values(patternsMap).flat();
	for (const p of allPatterns) assertExactSize(p, `Seed pattern "${p.name}"`);
	const [vSnap, pSnap, rSnap] = await Promise.all([
		getDocs(collection(db, Collections.VEHICLES)),
		getDocs(collection(db, Collections.PATTERNS)),
		getDocs(collection(db, Collections.REQUESTS)),
	]);
	const existing = new Set([
		...vSnap.docs.map((d) => d.ref.path),
		...pSnap.docs.map((d) => d.ref.path),
		...rSnap.docs.map((d) => d.ref.path),
	]);

	type WriteOp = { ref: ReturnType<typeof doc>; data: Record<string, unknown> };
	const ops: WriteOp[] = [
		...vehicles.map((v) => ({
			ref: doc(db, Collections.VEHICLES, v.id),
			data: {
				projectType: v.projectType ?? "vehicle",
				make: v.make ?? null,
				model: v.model ?? null,
				trim: v.trim ?? null,
				year: v.year ?? null,
				bodyStyle: v.bodyStyle ?? null,
				address: v.address ?? null,
				propertyLabel: v.propertyLabel ?? null,
				tags: v.tags,
				popular: v.popular ?? false,
				status: v.status,
				updatedAt: v.updatedAt,
				...(v.contributedBy ? { contributedBy: v.contributedBy } : {}),
			},
		})),
		...allPatterns.map((p) => ({
			ref: doc(db, Collections.PATTERNS, p.id),
			data: {
				vehicleId: p.vehicleId,
				projectType: p.projectType ?? "vehicle",
				category: p.category,
				zone: p.zone,
				customZoneLabel: p.customZoneLabel ?? null,
				name: p.name,
				coverage: p.coverage,
				svgPath: p.svgPath,
				svgUrl: p.svgUrl ?? null,
				widthInches: p.widthInches,
				heightInches: p.heightInches,
				revision: p.revision,
				notes: p.notes ?? null,
				isPublished: p.isPublished,
				createdAt:
					p.createdAt instanceof Date
						? Timestamp.fromDate(p.createdAt)
						: serverTimestamp(),
				updatedAt: serverTimestamp(),
			},
		})),
		...requests.map((r) => ({
			ref: doc(db, Collections.REQUESTS, r.id),
			data: {
				vehicle: r.vehicle,
				make: r.make,
				model: r.model,
				year: r.year,
				notes: r.notes,
				votes: r.votes,
				status: r.status,
				requestedAt: r.requestedAt,
			},
		})),
	];

	const toCreate = ops.filter((op) => !existing.has(op.ref.path));

	// Chunk into batches of 400
	for (let i = 0; i < toCreate.length; i += 400) {
		const batch = writeBatch(db);
		for (const op of toCreate.slice(i, i + 400)) {
			batch.set(op.ref, op.data);
		}
		await batch.commit();
	}
	return { created: toCreate.length, skipped: ops.length - toCreate.length };
}

// ─── Org converters ────────────────────────────
export function toOrganization(id: string, data: DocumentData): Organization {
	return {
		id,
		name: data.name ?? "",
		ownerId: data.ownerId ?? "",
		plan: data.plan ?? "starter",
		seats: data.seats ?? 1,
		stripeCustomerId: data.stripeCustomerId ?? null,
		stripePriceId: data.stripePriceId ?? null,
		subscriptionStatus: data.subscriptionStatus ?? null,
		cancelAtPeriodEnd: data.cancelAtPeriodEnd ?? false,
		currentPeriodEnd: data.currentPeriodEnd ? fromTimestamp(data.currentPeriodEnd) : null,
		createdAt: fromTimestamp(data.createdAt),
		updatedAt: fromTimestamp(data.updatedAt),
	};
}

export async function getOrg(orgId: string): Promise<Organization | null> {
	const snap = await getDoc(doc(db, Collections.ORGS, orgId));
	if (!snap.exists()) return null;
	return toOrganization(snap.id, snap.data());
}

export function subscribeToOrg(
	orgId: string,
	callback: (org: Organization | null) => void,
): () => void {
	return onSnapshot(
		doc(db, Collections.ORGS, orgId),
		(snap) => callback(snap.exists() ? toOrganization(snap.id, snap.data()) : null),
		// Non-members can't read the org doc — fall back to the shop's own status.
		() => callback(null),
	);
}

export interface OrgSummary {
	id: string;
	name: string;
	plan: Shop["plan"];
	role: ShopRole;
}

// Runs server-side (GET /api/orgs) — enumerating "orgs this uid belongs
// to" needs a collectionGroup("members") query, which the client SDK
// can't scope the way the server route does (see route comment).
export async function getUserOrgs(): Promise<OrgSummary[]> {
	const res = await authedFetch("/api/orgs");
	const d = await res.json();
	return d.orgs;
}

export interface OrgShopSummary {
	id: string;
	orgId: string;
	name: string;
	plan: Shop["plan"];
	seats: number;
	ownerId: string;
}

// Runs server-side (GET /api/orgs/[orgId]/shops) — shops/{shopId} itself
// stays deny-all client reads even for an org-wide member, so this is the
// only way to list which shops an org has.
export async function getOrgShops(orgId: string): Promise<OrgShopSummary[]> {
	const res = await authedFetch(`/api/orgs/${orgId}/shops`);
	const d = await res.json();
	return d.shops;
}

// Runs server-side (PATCH /api/users/active-shop) — validates membership
// and derives shopRole from the target shop's own member doc, so a
// switcher can never carry over a role from whichever shop was active
// before.
export async function switchActiveShop(shopId: string): Promise<{ shopId: string; shopRole: ShopRole }> {
	const res = await authedFetch("/api/users/active-shop", {
		method: "PATCH",
		body: JSON.stringify({ shopId }),
	});
	return res.json();
}

// ─── Groups (Phase 3 entity, Phase 5 client access) ───────────────────
// Mutations already go through src/routes/api/orgs/[orgId]/groups/** as
// of Phase 3. Listing is a direct client read — firestore.rules already
// allows it (read if isOrgMember(orgId)), same pattern as orgs/shops.
export function toGroup(id: string, data: DocumentData): Group {
	return {
		id,
		orgId: data.orgId ?? "",
		name: data.name ?? "",
		role: data.role ?? "tech",
		shopIds: data.shopIds ?? null,
		createdAt: fromTimestamp(data.createdAt),
		updatedAt: fromTimestamp(data.updatedAt),
	};
}

export function toGroupMember(data: DocumentData): GroupMember {
	return {
		uid: data.uid ?? "",
		orgId: data.orgId ?? "",
		groupId: data.groupId ?? "",
		joinedAt: fromTimestamp(data.joinedAt),
	};
}

export async function getOrgGroups(orgId: string): Promise<Group[]> {
	const snap = await getDocs(collection(db, Collections.ORGS, orgId, "groups"));
	return snap.docs.map((d) => toGroup(d.id, d.data()));
}

export async function getGroupMembers(orgId: string, groupId: string): Promise<GroupMember[]> {
	const snap = await getDocs(collection(db, Collections.ORGS, orgId, "groups", groupId, "groupMembers"));
	return snap.docs.map((d) => toGroupMember(d.data()));
}

export async function createGroup(
	orgId: string,
	name: string,
	role: ShopRole,
	shopIds: string[] | null,
): Promise<Group> {
	const res = await authedFetch(`/api/orgs/${orgId}/groups`, {
		method: "POST",
		body: JSON.stringify({ name, role, shopIds }),
	});
	const d = await res.json();
	return { ...d, createdAt: new Date(), updatedAt: new Date() };
}

export async function updateGroup(
	orgId: string,
	groupId: string,
	patch: { name?: string; role?: ShopRole; shopIds?: string[] | null },
): Promise<void> {
	await authedFetch(`/api/orgs/${orgId}/groups/${groupId}`, {
		method: "PATCH",
		body: JSON.stringify(patch),
	});
}

export async function deleteGroup(orgId: string, groupId: string): Promise<void> {
	await authedFetch(`/api/orgs/${orgId}/groups/${groupId}`, { method: "DELETE" });
}

export async function addGroupMember(orgId: string, groupId: string, uid: string): Promise<void> {
	await authedFetch(`/api/orgs/${orgId}/groups/${groupId}/members/${uid}`, { method: "POST" });
}

export async function removeGroupMember(orgId: string, groupId: string, uid: string): Promise<void> {
	await authedFetch(`/api/orgs/${orgId}/groups/${groupId}/members/${uid}`, { method: "DELETE" });
}

export function toOrgMember(data: DocumentData): OrgMember {
	return {
		uid: data.uid ?? "",
		orgId: data.orgId ?? "",
		directRole: data.directRole ?? null,
		directShopIds: data.directShopIds ?? null,
		role: data.role ?? "tech",
		shopIds: data.shopIds ?? null,
		displayName: data.displayName ?? "",
		email: data.email ?? "",
		joinedAt: fromTimestamp(data.joinedAt),
	};
}

// ─── Shop converters ──────────────────────────
export function toShop(id: string, data: DocumentData): Shop {
	return {
		id,
		orgId: data.orgId ?? null,
		name: data.name ?? "",
		plan: data.plan ?? "starter",
		seats: data.seats ?? 1,
		ownerId: data.ownerId ?? "",
		stripeCustomerId: data.stripeCustomerId ?? null,
		stripePriceId: data.stripePriceId ?? null,
		subscriptionStatus: data.subscriptionStatus ?? null,
		currentPeriodEnd: data.currentPeriodEnd
			? fromTimestamp(data.currentPeriodEnd)
			: null,
		createdAt: fromTimestamp(data.createdAt),
		updatedAt: fromTimestamp(data.updatedAt),
	};
}

export function toShopMember(data: DocumentData): ShopMember {
	return {
		uid: data.uid ?? "",
		shopId: data.shopId ?? "",
		role: data.role ?? "tech",
		displayName: data.displayName ?? "",
		email: data.email ?? "",
		joinedAt: fromTimestamp(data.joinedAt),
	};
}

export function toShopInvite(id: string, data: DocumentData): ShopInvite {
	return {
		id,
		shopId: data.shopId ?? "",
		shopName: data.shopName ?? "",
		role: data.role ?? "tech",
		email: data.email ?? null,
		createdBy: data.createdBy ?? "",
		status: data.status ?? "pending",
		createdAt: fromTimestamp(data.createdAt),
		expiresAt: fromTimestamp(data.expiresAt),
	};
}

// ─── Shop CRUD ────────────────────────────────
// Runs server-side (POST /api/shops) — writes to the orgs collection, and
// firestore.rules only permits self-bootstrap create there, not the
// multi-doc batch this needs. `ownerId` is implicit (the authed caller);
// kept as a parameter so call sites don't change.
export async function createShop(
	_ownerId: string,
	name: string,
	plan: Shop["plan"] = "starter",
): Promise<Shop> {
	const res = await authedFetch("/api/shops", {
		method: "POST",
		body: JSON.stringify({ name, plan }),
	});
	const d = await res.json();
	return {
		...d,
		currentPeriodEnd: d.currentPeriodEnd ? new Date(d.currentPeriodEnd) : null,
		createdAt: new Date(d.createdAt),
		updatedAt: new Date(d.updatedAt),
	};
}

export async function getShop(shopId: string): Promise<Shop | null> {
	const snap = await getDoc(doc(db, Collections.SHOPS, shopId));
	if (!snap.exists()) return null;
	return toShop(snap.id, snap.data());
}

export async function updateShop(
	shopId: string,
	patch: Partial<Pick<Shop, "name" | "plan" | "seats" | "stripeCustomerId" | "stripePriceId" | "subscriptionStatus" | "currentPeriodEnd">>,
): Promise<void> {
	await updateDoc(doc(db, Collections.SHOPS, shopId), {
		...patch,
		updatedAt: serverTimestamp(),
	});
}

export function subscribeToShop(
	shopId: string,
	callback: (shop: Shop | null) => void,
): () => void {
	return onSnapshot(doc(db, Collections.SHOPS, shopId), (snap) => {
		callback(snap.exists() ? toShop(snap.id, snap.data()) : null);
	});
}

// ─── Shop members ─────────────────────────────
export async function getShopMembers(shopId: string): Promise<ShopMember[]> {
	const snap = await getDocs(collection(db, Collections.SHOPS, shopId, "members"));
	return snap.docs.map((d) => toShopMember({ ...d.data(), uid: d.id }));
}

export function subscribeToShopMembers(
	shopId: string,
	callback: (members: ShopMember[]) => void,
): () => void {
	return onSnapshot(
		collection(db, Collections.SHOPS, shopId, "members"),
		(snap) => callback(snap.docs.map((d) => toShopMember({ ...d.data(), uid: d.id }))),
	);
}

// Runs server-side (PATCH/DELETE /api/shops/[shopId]/members/[uid]) — the
// route enforces the last-owner invariant and the role-escalation cap,
// neither of which security rules can express.
export async function removeShopMember(shopId: string, uid: string): Promise<void> {
	await authedFetch(`/api/shops/${shopId}/members/${uid}`, { method: "DELETE" });
}

export async function updateShopMemberRole(
	shopId: string,
	uid: string,
	role: ShopRole,
): Promise<void> {
	await authedFetch(`/api/shops/${shopId}/members/${uid}`, {
		method: "PATCH",
		body: JSON.stringify({ role }),
	});
}

// ─── Shop invites ─────────────────────────────
// Runs server-side (POST /api/shops/[shopId]/invites) — the route caps the
// invite's role at the caller's own, which a client write can't be trusted
// to enforce.
export async function createShopInvite(
	shopId: string,
	_shopName: string,
	_createdBy: string,
	role: ShopRole = "tech",
	email: string | null = null,
): Promise<ShopInvite> {
	const res = await authedFetch(`/api/shops/${shopId}/invites`, {
		method: "POST",
		body: JSON.stringify({ role, email }),
	});
	const d = await res.json();
	return { ...d, createdAt: new Date(d.createdAt), expiresAt: new Date(d.expiresAt) };
}

export async function getShopInvite(token: string): Promise<ShopInvite | null> {
	const snap = await getDoc(doc(db, Collections.SHOP_INVITES, token));
	if (!snap.exists()) return null;
	return toShopInvite(snap.id, snap.data());
}

// Runs server-side (POST /api/shops/invites/[token]/accept) — role comes
// from the stored invite doc only, never from the caller, closing the
// self-escalation gap a client write could exploit.
export async function acceptShopInvite(
	token: string,
	_uid: string,
	_displayName: string,
	_email: string,
): Promise<void> {
	await authedFetch(`/api/shops/invites/${token}/accept`, { method: "POST" });
}

export async function revokeShopInvite(token: string): Promise<void> {
	await authedFetch(`/api/shops/invites/${token}`, { method: "DELETE" });
}

export async function getShopInvitesByShop(shopId: string): Promise<ShopInvite[]> {
	const q = query(
		collection(db, Collections.SHOP_INVITES),
		where("shopId", "==", shopId),
		where("status", "==", "pending"),
		orderBy("createdAt", "desc"),
	);
	const snap = await getDocs(q);
	return snap.docs.map((d) => toShopInvite(d.id, d.data()));
}

// ─── Plotter Device CRUD ──────────────────────

function toPlotterDevice(id: string, data: DocumentData): PlotterDevice {
	return {
		id,
		userId:          data.userId ?? "",
		name:            data.name ?? "",
		presetName:      data.presetName ?? "",
		manufacturer:    data.manufacturer ?? "",
		model:           data.model ?? "",
		protocol:        data.protocol ?? "hpgl",
		connection:      data.connection ?? "download",
		maxMediaWidthMm: data.maxMediaWidthMm ?? 0,
		ipAddress:       data.ipAddress,
		port:            data.port,
		baudRate:        data.baudRate,
		serialPort:      data.serialPort,
		agentUrl:        data.agentUrl,
		compatNote:      data.compatNote,
		vendorId:        data.vendorId,
		productId:       data.productId,
		lastConnectedAt: data.lastConnectedAt ? fromTimestamp(data.lastConnectedAt) : null,
		createdAt:       fromTimestamp(data.createdAt),
		updatedAt:       fromTimestamp(data.updatedAt),
	};
}

export async function getUserPlotters(uid: string): Promise<PlotterDevice[]> {
	const q = query(
		collection(db, Collections.PLOTTERS),
		where("userId", "==", uid),
		orderBy("createdAt", "asc"),
	);
	const snap = await getDocs(q);
	return snap.docs.map((d) => toPlotterDevice(d.id, d.data()));
}

export async function savePlotter(plotter: PlotterDevice): Promise<void> {
	// Firestore's setDoc rejects explicit `undefined` field values (throws
	// "Unsupported field value: undefined"). PlotterDevice has several optional
	// fields (vendorId, ipAddress, serialPort, ...) that are `undefined` rather
	// than omitted depending on connection type — strip them before writing.
	const data: Record<string, unknown> = { ...plotter, updatedAt: serverTimestamp() };
	for (const key of Object.keys(data)) {
		if (data[key] === undefined) delete data[key];
	}
	await setDoc(
		doc(db, Collections.PLOTTERS, plotter.id),
		data,
		{ merge: true },
	);
}

export async function deletePlotter(id: string): Promise<void> {
	await deleteDoc(doc(db, Collections.PLOTTERS, id));
}

export function subscribeToPlotters(
	uid: string,
	callback: (plotters: PlotterDevice[]) => void,
): Unsubscribe {
	const q = query(
		collection(db, Collections.PLOTTERS),
		where("userId", "==", uid),
		orderBy("createdAt", "asc"),
	);
	return onSnapshot(q, (snap) => {
		callback(snap.docs.map((d) => toPlotterDevice(d.id, d.data())));
	});
}

// ─── Insight converters ───────────────────────
export function toInsightPost(id: string, data: DocumentData): InsightPost {
	return {
		id,
		slug:             data.slug             ?? "",
		title:            data.title            ?? "",
		excerpt:          data.excerpt          ?? "",
		content:          data.content          ?? "",
		category:         data.category         ?? "guides",
		tags:             data.tags             ?? [],
		status:           data.status           ?? "draft",
		coverImageUrl:    data.coverImageUrl    ?? null,
		author:           data.author           ?? "OmniPlot",
		readTimeMinutes:  data.readTimeMinutes  ?? 1,
		viewCount:        data.viewCount        ?? 0,
		metaTitle:        data.metaTitle        ?? null,
		metaDescription:  data.metaDescription  ?? null,
		publishedAt:      data.publishedAt ? fromTimestamp(data.publishedAt) : null,
		createdAt:        fromTimestamp(data.createdAt),
		updatedAt:        fromTimestamp(data.updatedAt),
	};
}

// ─── Insight CRUD ─────────────────────────────
export async function getPublishedInsights(): Promise<InsightPost[]> {
	const q = query(
		collection(db, Collections.INSIGHTS),
		where("status", "==", "published"),
		orderBy("publishedAt", "desc"),
		limit(100),
	);
	const snap = await getDocs(q);
	return snap.docs.map((d) => toInsightPost(d.id, d.data()));
}

export async function getInsightBySlug(slug: string): Promise<InsightPost | null> {
	const q = query(
		collection(db, Collections.INSIGHTS),
		where("slug", "==", slug),
		where("status", "==", "published"),
		limit(1),
	);
	const snap = await getDocs(q);
	if (snap.empty) return null;
	return toInsightPost(snap.docs[0].id, snap.docs[0].data());
}

export async function getAllInsights(): Promise<InsightPost[]> {
	// No orderBy — avoids composite index requirement. Sort client-side.
	const q = query(
		collection(db, Collections.INSIGHTS),
		limit(200),
	);
	const snap = await getDocs(q);
	return snap.docs
		.map((d) => toInsightPost(d.id, d.data()))
		.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

export async function createInsightPost(
	data: Omit<InsightPost, "id" | "createdAt" | "updatedAt">,
): Promise<string> {
	const ref = doc(collection(db, Collections.INSIGHTS));
	await setDoc(ref, {
		...data,
		publishedAt: data.publishedAt ? Timestamp.fromDate(data.publishedAt) : null,
		createdAt: serverTimestamp(),
		updatedAt: serverTimestamp(),
	});
	return ref.id;
}

export async function updateInsightPost(
	id: string,
	patch: Partial<Omit<InsightPost, "id" | "createdAt">>,
): Promise<void> {
	const { publishedAt, ...rest } = patch;
	await updateDoc(doc(db, Collections.INSIGHTS, id), {
		...rest,
		...(publishedAt !== undefined
			? { publishedAt: publishedAt ? Timestamp.fromDate(publishedAt) : null }
			: {}),
		updatedAt: serverTimestamp(),
	});
}

export async function deleteInsightPost(id: string): Promise<void> {
	await deleteDoc(doc(db, Collections.INSIGHTS, id));
}

// ─── Plotter Error Reports ────────────────────

function toPlotterErrorReport(id: string, data: DocumentData): PlotterErrorReport {
	return {
		id,
		userId:       data.userId       ?? "",
		userEmail:    data.userEmail    ?? null,
		displayName:  data.displayName  ?? null,
		plotterPreset: data.plotterPreset ?? "",
		connection:   data.connection   ?? "",
		protocol:     data.protocol     ?? "",
		errorCode:    data.errorCode    ?? "UNKNOWN",
		errorTitle:   data.errorTitle   ?? "",
		errorRaw:     data.errorRaw     ?? "",
		agentVersion: data.agentVersion ?? null,
		userAgent:    data.userAgent    ?? "",
		autoReported: data.autoReported ?? false,
		resolvedAt:   data.resolvedAt ? fromTimestamp(data.resolvedAt) : null,
		createdAt:    fromTimestamp(data.createdAt),
	};
}

// Client-side dedup: same user+code+preset within 5 minutes won't double-log.
const _errorLogCache = new Map<string, number>();

export async function logPlotterError(
	report: Omit<PlotterErrorReport, "id" | "createdAt" | "resolvedAt">,
): Promise<void> {
	const key = `${report.userId}:${report.errorCode}:${report.plotterPreset}`;
	const lastLogged = _errorLogCache.get(key) ?? 0;
	if (Date.now() - lastLogged < 5 * 60 * 1000) return;
	_errorLogCache.set(key, Date.now());

	const ref = doc(collection(db, Collections.PLOTTER_ERRORS));
	await setDoc(ref, {
		...report,
		resolvedAt: null,
		createdAt: serverTimestamp(),
	});
}

export async function getPlotterErrors(maxResults = 150): Promise<PlotterErrorReport[]> {
	// No orderBy — sort client-side to avoid composite index requirement
	const q = query(collection(db, Collections.PLOTTER_ERRORS), limit(maxResults));
	const snap = await getDocs(q);
	return snap.docs
		.map((d) => toPlotterErrorReport(d.id, d.data()))
		.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

export async function resolvePlotterError(id: string): Promise<void> {
	await updateDoc(doc(db, Collections.PLOTTER_ERRORS, id), {
		resolvedAt: serverTimestamp(),
	});
}
