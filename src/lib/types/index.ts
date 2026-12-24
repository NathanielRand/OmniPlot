// ─────────────────────────────────────────────
// OmniPlot — GLOBAL TYPE DEFINITIONS
// ─────────────────────────────────────────────

// ─── User & Auth ─────────────────────────────
export type UserTier = "free" | "lite" | "pro" | "admin";

export interface UserProfile {
	uid: string;
	email: string;
	billingEmail: string | null;
	displayName: string;
	photoURL: string | null;
	phone: string | null;
	tier: UserTier;
	// Admin-owned (Admin → Users). A suspended account is signed out and
	// blocked by firestore.rules and every authenticated API route.
	status: "active" | "suspended";
	createdAt: Date;
	updatedAt: Date;

	// Usage tracking
	usage: {
		cutCount: number;
		lastCutAt: Date | null;
		monthlyCount: number;
		monthResetAt: Date;
		dailyCount: number;
		dayResetAt: Date | null;
		/** Completed cuts per UTC calendar month ("YYYY-MM"). */
		byMonth?: Record<string, number>;
	};

	// Subscription
	subscription: {
		stripeCustomerId:     string | null;
		stripePriceId:        string | null;
		stripeSubscriptionId: string | null;
		status: "active" | "canceled" | "past_due" | "trialing" | "paused" | "unpaid" | "incomplete" | "incomplete_expired" | null;
		// True when billing is on hold via self-service `pause_collection` —
		// distinct from `status`, which Stripe leaves as "active" throughout.
		pausedCollection: boolean;
		currentPeriodEnd: Date | null;
		trialEnd:         Date | null;
		cancelAtPeriodEnd: boolean;
	};

	// Preferences
	preferences: {
		theme: "dark" | "light" | "system";
		defaultPlotter: string | null;
		defaultMaterial: string | null;
		units: "inches" | "mm";
		autoNest: boolean;
	};

	// Optional email/alert preferences. Financial notices (receipts, upcoming
	// charges, failed payments, cancellations, refunds) are NOT in here and
	// cannot be disabled — see $lib/billing-notices.
	notificationPrefs: {
		jobComplete: boolean;
		jobFailed: boolean;
		usageWarning: boolean;
		changelog: boolean;
		newsletter: boolean;
	};

	// Session tracking — used for concurrent-session enforcement
	activeSessionId: string | null;

	// Shop membership
	shopId: string | null;
	shopRole: ShopRole | null;
}

// ─── Shop / Org hierarchy ─────────────────────
export type ShopPlan = "starter" | "team" | "studio";
export type ShopRole = "owner" | "manager" | "tech";
export type InviteStatus = "pending" | "accepted" | "revoked";

// Top of the hierarchy — the paying entity. Billing fields live here as of
// Phase 4; Shop keeps its own copies too (checkout/webhook/ledger no longer
// write them, but nothing reads-deletes the fields — additive migration,
// same as every prior phase).
export interface Organization {
	id: string;
	name: string;
	ownerId: string;
	plan: ShopPlan;
	seats: number; // org-wide pool, shared across every shop under it
	stripeCustomerId: string | null;
	stripePriceId: string | null;
	subscriptionStatus: "active" | "canceled" | "past_due" | "trialing" | "unpaid" | "incomplete" | "incomplete_expired" | null;
	cancelAtPeriodEnd: boolean;
	currentPeriodEnd: Date | null;
	createdAt: Date;
	updatedAt: Date;
}

// orgs/{orgId}/members/{uid} — the resolved permission record. Precomputed
// (not derived at request time) because Firestore rules can't walk an
// org→group→role chain per request.
//
// `role`/`shopIds` are the EFFECTIVE grant — max(directRole, every group
// this member belongs to) — and are what permission checks should read.
// `directRole`/`directShopIds` are the grant that comes from shop
// membership alone, independent of any group; recompute uses them as a
// floor so leaving/losing a group can never erode a shop-membership grant.
export interface OrgMember {
	uid: string;
	orgId: string;
	role: ShopRole;
	shopIds: string[] | null; // null = org-wide
	// Null when this member's only grant comes from group membership.
	directRole: ShopRole | null;
	directShopIds: string[] | null;
	displayName: string;
	email: string;
	joinedAt: Date;
}

// orgs/{orgId}/groups/{groupId} — an org-level group whose role grant is
// scoped to one or more shops, or org-wide. Named "Group" (not "Team") to
// avoid colliding with the "Team" ShopPlan tier already user-visible in
// the pricing modal and plan badges.
export interface Group {
	id: string;
	orgId: string;
	name: string;
	role: ShopRole;
	shopIds: string[] | null; // null = org-wide
	createdAt: Date;
	updatedAt: Date;
}

// orgs/{orgId}/groups/{groupId}/groupMembers/{uid}
export interface GroupMember {
	uid: string;
	orgId: string;
	groupId: string;
	joinedAt: Date;
}

export interface Shop {
	id: string;
	// Null until the Phase 1 backfill runs.
	orgId: string | null;
	name: string;
	plan: ShopPlan;
	seats: number; // max active members
	ownerId: string;
	// Stripe billing lives on the shop, not individual users
	stripeCustomerId: string | null;
	stripePriceId: string | null;
	subscriptionStatus: "active" | "canceled" | "past_due" | "trialing" | "unpaid" | "incomplete" | "incomplete_expired" | null;
	currentPeriodEnd: Date | null;
	createdAt: Date;
	updatedAt: Date;
}

export interface ShopMember {
	uid: string;
	shopId: string;
	role: ShopRole;
	displayName: string;
	email: string;
	joinedAt: Date;
}

export interface ShopInvite {
	id: string; // doc ID is the token
	shopId: string;
	shopName: string;
	role: ShopRole;
	email: string | null; // null = open link (anyone with the token can join)
	createdBy: string; // uid of inviter
	status: InviteStatus;
	createdAt: Date;
	expiresAt: Date;
}

// ─── Project types (vehicle / residential / commercial / custom) ──
export type ProjectType = "vehicle" | "residential" | "commercial" | "custom";

// ─── Vehicle & Patterns ───────────────────────
export type BuiltinBodyStyle = "sedan" | "coupe" | "suv" | "truck" | "convertible" | "wagon" | "hatchback";
/** Built-in vehicle types plus any an admin added (Admin → Patterns → Options). */
export type BodyStyle = BuiltinBodyStyle | (string & {});

export interface Vehicle {
	id: string;
	// Defaults to "vehicle" when absent — preserves existing vehicle-only data.
	projectType?: ProjectType;
	// Vehicle subjects only.
	make?: string;
	model?: string;
	year?: number;
	variant?: string;
	bodyStyle?: BodyStyle;
	// Residential/commercial/custom subjects use these instead of make/model/year.
	address?: string;
	propertyLabel?: string;
	patternCount: number;
	thumbnailUrl?: string;
	createdAt: Date;
	updatedAt: Date;
	isPublished: boolean;
	tags: string[];
}

export type BuiltinPatternCategory =
	| "ppf"
	| "window-tint"
	| "vinyl"
	| "htv"
	| "gasket"
	| "stencil"
	| "signage";

/** Built-in categories plus any an admin added (Admin → Patterns → Options). */
export type PatternCategory = BuiltinPatternCategory | (string & {});

export type BuiltinPatternZone =
	// ── PPF zones ─────────────────────────────
	| "hood"
	| "hood-edge-left"
	| "hood-edge-right"
	| "fender-front-left"
	| "fender-front-right"
	| "fender-rear-left"
	| "fender-rear-right"
	| "bumper-front"
	| "bumper-rear"
	| "door-front-left"
	| "door-front-right"
	| "door-rear-left"
	| "door-rear-right"
	| "rocker-left"
	| "rocker-right"
	| "mirror-left"
	| "mirror-right"
	| "roof"
	| "trunk"
	| "a-pillar-left"
	| "a-pillar-right"
	| "headlight-left"
	| "headlight-right"
	| "foglight-left"
	| "foglight-right"
	// ── Window tint zones ──────────────────────
	| "windshield"
	| "windshield-strip"
	| "rear-windshield"
	| "sunroof"
	| "moonroof"
	| "window-front-left"
	| "window-front-right"
	| "window-rear-left"
	| "window-rear-right"
	| "quarter-window-left"
	| "quarter-window-right"
	| "vent-window-left"
	| "vent-window-right"
	// ── Residential zones ──────────────────────
	| "res-front-door-glass"
	| "res-front-door-sidelight"
	| "res-picture-window"
	| "res-living-room-window"
	| "res-bedroom-window"
	| "res-bathroom-window"
	| "res-kitchen-window"
	| "res-sliding-glass-door"
	| "res-basement-window"
	| "res-garage-window"
	| "res-sunroom-window"
	| "res-skylight"
	// ── Commercial zones ───────────────────────
	| "com-storefront-window"
	| "com-entry-door-glass"
	| "com-display-window"
	| "com-lobby-window"
	| "com-office-window"
	| "com-conference-room-window"
	| "com-curtain-wall"
	| "com-transom-window"
	| "com-skylight"
	| "custom";

/** Built-in zones plus any an admin added (Admin → Patterns → Options). */
export type PatternZone = BuiltinPatternZone | (string & {});

export type PatternCoverage = "full" | "partial" | "edge-only";

export interface Pattern {
	id: string;
	vehicleId: string;
	// Defaults to "vehicle" when absent — preserves existing vehicle-only data.
	projectType?: ProjectType;
	category: PatternCategory;
	zone: PatternZone;
	// User-provided label for zone === "custom" — lets shops name their own
	// zones instead of every custom piece being lumped under "Custom / Other".
	customZoneLabel?: string;
	name: string;
	coverage: PatternCoverage;
	svgPath: string; // The actual SVG path data
	svgUrl?: string; // URL to full SVG file in Cloud Storage
	widthInches: number;
	heightInches: number;
	revision: string; // e.g. "2024-11"
	/**
	 * The community submission (UserPattern id) this catalog pattern was
	 * published from. Lets an admin revoke it, and lets deleting it return the
	 * submitter's copy to private. Absent on admin-authored patterns and on
	 * approvals made before this link existed.
	 */
	sourcePatternId?: string;
	notes?: string;
	isPublished: boolean;
	createdAt: Date;
	updatedAt: Date;
}

// ─── Tint Film ────────────────────────────────
export interface TintFilm {
	id: string;
	name: string;
	manufacturer: string;
	sku: string;
	widthInches: number;
	heightInches: number;
	vlt: number; // Visible Light Transmission %, e.g. 35 = 35% VLT
	series: string; // e.g. "Ceramic", "Carbon", "Dyed"
	irRejection?: number; // % infrared rejection
}

// ─── Canvas / Editor ─────────────────────────
export interface CanvasItem {
	id: string;
	patternId: string;
	pattern: Pattern;
	// Position on the material sheet (in inches)
	x: number;
	y: number;
	width: number;
	height: number;
	rotation: number;
	flippedH: boolean;
	flippedV: boolean;
	scale: number;
	layer: number;
	locked: boolean;
	color: string; // Display color for this item
	label?: string;
	outOfBounds?: boolean; // True when item doesn't fit within the material sheet
}

export interface MaterialSheet {
	id: string;
	name: string;
	widthInches: number;
	heightInches: number;
	manufacturer: string;
	sku: string;
}

export type CanvasTool = "select" | "pan" | "zoom-in" | "zoom-out";

export interface CanvasState {
	items: CanvasItem[];
	sheet: MaterialSheet;
	selectedIds: string[];
	zoom: number; // percent, e.g. 100
	panX: number;
	panY: number;
	tool: CanvasTool;
	showGrid: boolean;
	showRulers: boolean;
	rulerStepInches: number; // ruler tick spacing: 1, 5, or 10
	snapToGrid: boolean;
	gridSizeInches: number;
	bufferInches: number; // minimum clearance nesting keeps between pieces; negative = intentional overlap
	/** Length of the FULL job along the roll, when `items` is only part of it
	 *  (resuming an interrupted cut). Plotter orientation mirroring (flipH)
	 *  reflects about this length so resumed pieces land exactly where the
	 *  original job placed them. Omitted = computed from `items`. */
	jobLengthInches?: number;
}

// ─── Cut Jobs ─────────────────────────────────
export type JobStatus = "draft" | "ready" | "cutting" | "complete" | "error" | "cancelled";
export type ExportFormat = "hpgl" | "svg" | "dxf" | "pdf";
/** How the cut left OmniPlot: sent to a connected plotter, the "download"
 *  connection's PLT file, or Export → HPGL from the studio menu. */
export type CutSource = "plotter" | "download" | "export";

/**
 * One cut, written only by the server (/api/cuts) in the same transaction
 * that updates the user's usage counters and the platform's daily totals —
 * so the job list, the allowance and admin stats can't disagree.
 * Jobs written before Sep 2026 also carry a full `canvasState`.
 */
export interface CutJob {
	id: string;
	userId: string;
	vehicleId: string;
	/** Every vehicle/project on the sheet (a job can mix several). */
	vehicleIds?: string[];
	patternIds?: string[];
	vehicle?: Vehicle;
	name: string;
	/** Readable label for what was cut, stored at record time. */
	subject?: string;
	status: JobStatus;
	source?: CutSource;
	canvasState?: CanvasState;
	plotterConfig: Pick<PlotterConfig, "name" | "connection" | "protocol"> & Partial<PlotterConfig>;
	materialSheet: Pick<MaterialSheet, "name" | "widthInches"> & Partial<MaterialSheet>;
	exportFormat: ExportFormat;

	// Metrics
	metrics: {
		materialEfficiency: number; // 0–1
		totalPathLengthMm: number;
		estimatedCutSeconds: number;
		itemCount: number;
		/** Pieces actually sent — less than itemCount for a failed/cancelled cut. */
		patternsCompleted?: number;
		sheetArea: number;
		usedArea: number;
	};
	/** True once this job has been counted against the user's allowance. */
	counted?: boolean;

	createdAt: Date;
	updatedAt: Date;
	completedAt: Date | null;
	exportUrl: string | null;
}

// ─── Plotter ──────────────────────────────────
// hpgl   — Standard HPGL: VS in cm/s, FS in grams. Correct for VEVOR, USCutter, GCC, Mimaki, and most budget cutters.
// roland — Roland CAMM-1 HPGL extension: VS in mm/s (non-standard), FS in grams.
// hpgl2  — HPGL/2: VS in cm/s, FC in 0–38 units. Graphtec FC9000, Summa S2.
// gpgl   — Silhouette proprietary: no serial force command.
export type PlotterProtocol = "hpgl" | "roland" | "hpgl2" | "gpgl";
export type PlotterConnection =
	| "usb-serial"
	| "network"
	| "download"
	| "cut-agent";

export type PlotterStatus = "idle" | "cutting" | "paused" | "error" | "offline";

/** A registered, user-owned cutting device persisted in Firestore. */
export interface PlotterDevice {
	id: string;
	userId: string;
	name: string;             // user-assigned label, e.g. "Bay 1 Roland"
	presetName: string;       // PLOTTER_PRESETS[].name
	manufacturer: string;
	model: string;
	protocol: PlotterProtocol;
	connection: PlotterConnection;
	maxMediaWidthMm: number;
	ipAddress?: string;
	port?: number;
	baudRate?: number;
	serialPort?: string;
	agentUrl?: string;
	compatNote?: string;
	vendorId?: number;   // USB VID — captured on connect, used to auto-match this device on reconnect
	productId?: number;  // USB PID
	lastConnectedAt?: Date | null;
	createdAt: Date;
	updatedAt: Date;
}

export interface PlotterConfig {
	id: string;
	name: string;
	manufacturer: string;
	model: string;
	protocol: PlotterProtocol;
	connection: PlotterConnection;

	// Cut settings
	bladeForce: number; // grams
	cuttingSpeed: number; // mm/s
	passes: number;
	overcut: number; // mm
	offsetBlade: number; // mm

	// Sheet / hardware constraints
	mediaWidthMm: number;       // configured working width
	maxMediaWidthMm: number;    // hardware max cutting width (from preset)
	originX: number;
	originY: number;
	/** Plotter orientation calibration (set from the orientation test cut):
	 *  mirror the cut along the roll length (x) so it matches the canvas. */
	flipH: boolean;
	/** Mirror the cut across the roll width (y) so it matches the canvas. */
	flipV: boolean;

	// Network/serial config
	ipAddress?: string;
	port?: number;
	baudRate?: number;
	serialPort?: string;
	agentUrl?: string;  // Cut-Agent URL, default "http://localhost:7878"
	vendorId?: number;  // USB VID of the last-connected serial device — used to auto-match on reconnect
	productId?: number; // USB PID

	// Compatibility note shown in UI (e.g. for Silhouette proprietary protocol)
	compatNote?: string;
}

// ─── Admin ────────────────────────────────────
export interface AdminStats {
	totalUsers: number;
	activeToday: number;
	activeMTD: number;
	tierBreakdown: Record<UserTier, number>;
	totalCuts: number;
	cutsToday: number;
	cutsThisMonth: number;
	revenue: {
		mrr: number;
		arr: number;
		lifetimeValue: number;
	};
	topVehicles: Array<{ vehicleId: string; name: string; count: number }>;
	recentJobs: CutJob[];
}

export interface AdminUser extends UserProfile {
	// Additional admin-visible fields
	ipAddress?: string;
	lastSeen?: Date;
	flagged?: boolean;
	notes?: string;
}

// ─── Pattern Library Admin ────────────────────
export type PatternStatus = "published" | "draft" | "review";
export type RequestStatus = "queued" | "in-progress" | "done";

export interface VehicleEntry {
	id: string;
	// Defaults to "vehicle" when absent — preserves existing vehicle-only data.
	projectType?: ProjectType;
	make?: string;
	model?: string;
	/** Trim / variant ("Sport", "Crew Cab"). Absent = the base / unspecified trim. */
	trim?: string;
	year?: number;
	bodyStyle?: BodyStyle;
	// Residential/commercial/custom subjects use these instead of make/model/year.
	address?: string;
	propertyLabel?: string;
	tags: string[];
	popular?: boolean;
	status: PatternStatus;
	updatedAt: string;
	// uid of the community member whose approved submission created this
	// subject. Absent for subjects an admin added by hand.
	contributedBy?: string;
}

/** A run of model years an admin groups under one name ("Gen 3", "NA Miata"), inclusive. */
export interface Generation {
	label: string;
	from: number;
	to: number;
}

/**
 * Imagery for the vehicle browser, keyed by `vehicleMediaId`. One doc per make
 * (logo + cover image), per model (image) and — later — per trim (image).
 * Every field is optional: the UI falls back to a monogram / silhouette.
 */
export interface VehicleMedia {
	id: string;
	/** "subject" = a residential / commercial / custom project (one image, keyed by type + label). */
	kind: "make" | "model" | "trim" | "subject" | "generation" | "year";
	make: string;
	model?: string;
	trim?: string;
	/** "generation" docs: the generation's name. "year" docs: one model year. */
	generation?: string;
	year?: number;
	projectType?: ProjectType;
	/** Display name for "subject" records. */
	label?: string;
	logoUrl?: string;
	imageUrl?: string;
	/** Where the cover image stays centered when cropped, as 0–100 percentages (centered when absent). */
	imageFocus?: { x: number; y: number };
	/** Storage object path + content hash per slot — used to clean up on replace and to spot duplicate uploads. */
	logoPath?: string;
	imagePath?: string;
	logoHash?: string;
	imageHash?: string;
	/** "model" docs only: how the admin groups this model's years. A year in no range stays on its own. */
	generations?: Generation[];
}

export interface PatternRequest {
	id: string;
	/** Display title — "2024 Toyota GR86", or the property/project name. */
	vehicle: string;
	projectType?: ProjectType; // absent on older (vehicle-only) requests
	make: string;
	model: string;
	year: number;
	notes: string;
	votes: number;
	status: RequestStatus;
	requestedAt: string;
	requestedBy?: string; // uid; absent on requests made before this was tracked
}

/**
 * One record per make/model (or property/project) in `demand/{id}` — requests and
 * votes both land here. `votes` is distinct people plus `legacyVotes` (anonymous
 * votes from before votes were tracked per person). `year` is always 0: years
 * live in `yearVotes`, so a model's total is never the sum of its years.
 */
export interface DemandRecord extends PatternRequest {
	/** Distinct people who voted, tracked per person. */
	voters: number;
	legacyVotes: number;
	/** People happy with any year. */
	anyVotes: number;
	/** People who named this year (not counting `anyVotes`). */
	yearVotes: Record<string, number>;
}

// ─── Insights / Blog ─────────────────────────
export type InsightCategory = 'ppf' | 'window-tint' | 'guides' | 'vehicles';
export type InsightStatus   = 'draft' | 'published';

export interface InsightPost {
	id: string;
	slug: string;
	title: string;
	excerpt: string;
	content: string;          // HTML
	category: InsightCategory;
	tags: string[];
	status: InsightStatus;
	coverImageUrl: string | null;
	author: string;
	readTimeMinutes: number;
	viewCount: number;
	metaTitle: string | null;
	metaDescription: string | null;
	publishedAt: Date | null;
	createdAt: Date;
	updatedAt: Date;
}

// ─── User Patterns (private + community upload) ──
export type UserPatternStatus = "private" | "pending" | "approved" | "rejected";

export interface UserPattern {
	id: string;
	ownerId: string;           // uid of creator
	createdAt: Date;
	updatedAt: Date;
	submitToCommunity: boolean; // user wants this reviewed for public library
	isPublished: boolean;       // admin approved — visible in public library
	status: UserPatternStatus;
	adminNotes?: string;       // internal — never shown to the submitter
	rejectionReason?: string;  // shown to the submitter when status === "rejected"
	// Project type — what kind of surface this pattern was measured from
	projectType?: ProjectType; // defaults to "vehicle" when absent
	patternName?: string;      // "custom" projects: free-text project name
	address?: string;          // "residential"/"commercial": property address
	propertyLabel?: string;    // "residential"/"commercial": e.g. "Smith Residence", "Main St Storefront"
	// Vehicle (embedded — may not exist in public catalog)
	vehicleId?: string;        // set if linking to existing public vehicle
	make: string;
	models: string[];
	/** Trims / variants the pattern fits, e.g. ["Sport", "Crew Cab"]. Empty/absent = base. */
	trims?: string[];
	years: string[];   // e.g. ["2018", "2020-2024"]
	bodyStyle: BodyStyle;
	// Pattern geometry
	category: PatternCategory;
	zones: PatternZone[];
	// Parallel to `zones` — entry i is the user-given label for zones[i] when
	// zones[i] === "custom" (empty/absent otherwise). Lets a submission carry
	// several distinctly-named custom zones instead of collapsing them all
	// under one generic "Custom" tag.
	customZoneLabels?: string[];
	name: string;
	coverage: PatternCoverage;
	widthInches: number;
	heightInches: number;
	svgPath: string;
	notes?: string;
	// ── Tracking (support / product insight — set at upload, never user-edited) ──
	// Absent on patterns uploaded before tracking existed.
	source?: PatternUploadSource;
	/** Shared by every pattern saved from one upload (multi-piece saves). */
	batchId?: string;
	/** The uploader's plan when they saved it. */
	tierAtUpload?: string;
	geometry?: PatternGeometryStats;
	/** Content edits after upload (renames, re-imports, resizes). */
	editCount?: number;
}

/** How a private pattern got into the library. */
export type PatternUploadFlow  = "single" | "multi-individual" | "multi-extract";
export type PatternUploadInput =
	| "svg-file" | "svg-paste" | "path-paste"
	| "image-vectorize" | "image-cutout" | "image-trace"
	| "unknown";
export interface PatternUploadSource {
	flow: PatternUploadFlow;
	input: PatternUploadInput;
	/** The file was a PDF, rasterized before the image pipeline ran. */
	fromPdf?: boolean;
	fileName?: string;
	fileType?: string;
	fileBytes?: number;
	/** Patterns saved together in this upload. */
	batchSize?: number;
}
export interface PatternGeometryStats {
	pathBytes: number;
	/** Separate outlines (M/m commands). */
	subpaths: number;
	/** Drawing commands — a rough complexity measure. */
	commands: number;
}

/** Admin-only moderation state for a private pattern. Lives in its own
 *  server-only collection (patternModeration/{patternId}) so the owner can
 *  never read or clear it. */
export interface PatternModeration {
	flagged: boolean;
	flagReason?: string;
	note?: string;
	updatedBy?: string;
	updatedAt?: Date;
}

// ─── Pattern Adjustment Requests ─────────────
// Submitted by a user when they want to change an approved (locked) community pattern.
export interface PatternAdjustmentRequest {
	id: string;
	patternId: string;    // userPattern doc id
	requestedBy: string;  // uid
	notes: string;        // what the user wants changed
	status: "pending" | "approved" | "rejected";
	adminResponse?: string;
	createdAt: Date;
}

// ─── Plotter Error Reports ────────────────────
export interface PlotterErrorReport {
	id: string;
	userId: string;
	userEmail: string | null;
	displayName: string | null;
	plotterPreset: string;
	connection: string;
	protocol: string;
	errorCode: string;
	errorTitle: string;
	errorRaw: string;
	agentVersion: string | null;
	userAgent: string;
	/** true = escalate flag was set; auto-logged without user action */
	autoReported: boolean;
	resolvedAt: Date | null;
	createdAt: Date;
}

// ─── Server error logs ────────────────────────
export type ErrorLogSource = "api" | "webhook" | "unhandled";
export type ErrorLogSeverity = "error" | "warning";

export interface ErrorLogReport {
	id: string;
	fingerprint: string;
	source: ErrorLogSource;
	route: string;
	message: string;
	stack: string | null;
	severity: ErrorLogSeverity;
	uid: string | null;
	meta: Record<string, unknown>;
	occurrenceCount: number;
	firstSeenAt: Date;
	lastSeenAt: Date;
	resolvedAt: Date | null;
}

// ─── UI State ─────────────────────────────────
export interface Toast {
	id: string;
	type: "success" | "error" | "warning" | "info";
	title: string;
	message?: string;
	duration?: number;
	action?: { label: string; fn: () => void };
}

export interface Modal {
	id: string;
	component: any;
	props?: Record<string, unknown>;
}

// ─── API Responses ────────────────────────────
export interface ApiResponse<T = unknown> {
	data: T | null;
	error: string | null;
	status: number;
}

// ─── Pricing ──────────────────────────────────
export interface PricingPlan {
	id: UserTier;
	name: string;
	price: number; // Monthly USD
	yearlyPrice: number;
	description: string;
	features: string[];
	limits: {
		cutsPerDay: number | null; // null = unlimited
		cutsPerMonth: number | null;
		seats: number;
		customPatterns: boolean;
		aiAssist: boolean;
		prioritySupport: boolean;
		exportFormats: ExportFormat[];
	};
	popular?: boolean;
	badge?: string;
}
