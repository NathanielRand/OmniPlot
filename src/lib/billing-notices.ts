// Pure (no server imports) billing-notice logic, shared by the webhook, the
// cancel routes, the migration script's mirror and the unit tests.

/**
 * Financial notices. These are account-critical and can NEVER be switched off:
 * nothing in notification preferences is consulted for them, and
 * `sanitizeNotificationPrefs` strips any attempt to store a preference for one.
 */
export const FINANCIAL_NOTICE_KINDS = [
	'purchase_confirmation',
	'receipt',
	'refund',
	'upcoming_renewal',
	'payment_failed',
	'payment_action_required',
	'trial_ending',
	'cancel_scheduled',
	'reactivated',
	'plan_ended',
] as const;
export type FinancialNoticeKind = typeof FINANCIAL_NOTICE_KINDS[number];

export function isFinancialNotice(kind: string): kind is FinancialNoticeKind {
	return (FINANCIAL_NOTICE_KINDS as readonly string[]).includes(kind);
}

/** Optional (user-controllable) notification preferences. Financial notices are deliberately absent. */
export const NOTIFICATION_PREF_KEYS = ['jobComplete', 'jobFailed', 'usageWarning', 'changelog', 'newsletter'] as const;
export type NotificationPrefKey = typeof NOTIFICATION_PREF_KEYS[number];
export type NotificationPrefs = Record<NotificationPrefKey, boolean>;

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
	jobComplete: true,
	jobFailed: true,
	usageWarning: true,
	changelog: true,
	newsletter: false,
};

/** Whitelists known optional keys with boolean values; everything else (incl. any financial key) is dropped. */
export function sanitizeNotificationPrefs(input: unknown): NotificationPrefs {
	const src = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
	const out = { ...DEFAULT_NOTIFICATION_PREFS };
	for (const k of NOTIFICATION_PREF_KEYS) {
		if (typeof src[k] === 'boolean') out[k] = src[k] as boolean;
	}
	return out;
}

interface CancelFields {
	cancel_at_period_end?: boolean | null;
	cancel_at?: number | null;
}

/** A subscription is "scheduled to cancel" via either field — the portal can set `cancel_at` instead of `cancel_at_period_end`. */
export function isCancelScheduled(sub: CancelFields): boolean {
	return !!sub.cancel_at_period_end || (sub.cancel_at !== null && sub.cancel_at !== undefined);
}

/**
 * Did this `customer.subscription.updated` flip the cancellation schedule?
 * Needs `previous_attributes` — without a cancel field in it nothing flipped.
 */
export function cancelTransition(sub: CancelFields, previous: Record<string, unknown> | undefined | null): 'scheduled' | 'undone' | null {
	if (!previous || !('cancel_at_period_end' in previous || 'cancel_at' in previous)) return null;
	const prev: CancelFields = {
		cancel_at_period_end: 'cancel_at_period_end' in previous ? (previous.cancel_at_period_end as boolean) : sub.cancel_at_period_end,
		cancel_at: 'cancel_at' in previous ? (previous.cancel_at as number | null) : sub.cancel_at,
	};
	const was = isCancelScheduled(prev);
	const now = isCancelScheduled(sub);
	if (!was && now) return 'scheduled';
	if (was && !now) return 'undone';
	return null;
}

/**
 * The subscription an invoice belongs to. API versions before 2025-03-31 put
 * it at `invoice.subscription`; newer ones (this app pins 2026-04-22.dahlia)
 * moved it to `invoice.parent.subscription_details.subscription`. Reading only
 * the old field silently skipped every receipt and failed-payment notice.
 */
export function invoiceSubscriptionId(invoice: unknown): string | null {
	const inv = invoice as {
		subscription?: string | { id: string } | null;
		parent?: { subscription_details?: { subscription?: string | { id: string } | null } | null } | null;
	};
	const raw = inv.parent?.subscription_details?.subscription ?? inv.subscription ?? null;
	if (!raw) return null;
	return typeof raw === 'string' ? raw : raw.id;
}

export type BillingBanner =
	| { kind: 'past_due'; scope: 'user' | 'org' }
	| { kind: 'cancel_scheduled'; scope: 'user' | 'org'; endsOn: Date }
	| { kind: 'paused'; scope: 'user' }
	| { kind: 'ended'; scope: 'user'; key: string };

interface BannerSub {
	status: string | null;
	cancelAtPeriodEnd: boolean;
	pausedCollection?: boolean;
	currentPeriodEnd: Date | null;
	stripeSubscriptionId?: string | null;
}

/**
 * The single most important billing state to surface in-app, derived from the
 * live user/org doc (no stored notification to drift out of sync). Order:
 * payment problems, then a dead plan, then pause, then a pending cancellation.
 *
 * - `unpaid` is NOT an ended plan: the subscription still exists in Stripe and
 *   can be paid or canceled, so it's treated like past due.
 * - "ended" only shows for someone actually on the Free tier — a comped or
 *   admin account with a leftover canceled sub must not be told they're on Free.
 */
export function billingBannerFor(
	sub: BannerSub | null | undefined,
	opts: { scope?: 'user' | 'org'; tier?: string } = {},
): BillingBanner | null {
	if (!sub?.status) return null;
	const scope = opts.scope ?? 'user';
	if (sub.status === 'past_due' || sub.status === 'unpaid') return { kind: 'past_due', scope };
	if (sub.status === 'canceled' || sub.status === 'incomplete_expired') {
		if (scope !== 'user' || (opts.tier && opts.tier !== 'free')) return null;
		return { kind: 'ended', scope: 'user', key: sub.stripeSubscriptionId ?? sub.status };
	}
	if (sub.pausedCollection && scope === 'user') return { kind: 'paused', scope: 'user' };
	if (sub.cancelAtPeriodEnd && sub.currentPeriodEnd) {
		return { kind: 'cancel_scheduled', scope, endsOn: sub.currentPeriodEnd };
	}
	return null;
}

/**
 * The ONE Stripe param that clears a scheduled cancellation on `sub`.
 * A cancel can be `cancel_at_period_end` (in-app) or a fixed `cancel_at` (set in
 * the Billing Portal). Stripe also reports `cancel_at` when `cancel_at_period_end`
 * is true, and rejects an update that sets both — so send exactly one.
 */
export function clearCancelParams(sub: { cancel_at_period_end?: boolean | null; cancel_at?: number | null }): { cancel_at_period_end: false } | { cancel_at: '' } | Record<string, never> {
	if (sub.cancel_at_period_end) return { cancel_at_period_end: false };
	if (sub.cancel_at) return { cancel_at: '' };
	return {};
}
