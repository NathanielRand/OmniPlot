import { describe, expect, it } from 'vitest';
import {
	FINANCIAL_NOTICE_KINDS, billingBannerFor, cancelTransition, invoiceSubscriptionId, isCancelScheduled,
	isFinancialNotice, sanitizeNotificationPrefs, DEFAULT_NOTIFICATION_PREFS,
} from './billing-notices';

describe('financial notices cannot be disabled', () => {
	it('drops every financial key from stored preferences', () => {
		const attempt: Record<string, unknown> = { jobComplete: false };
		for (const k of FINANCIAL_NOTICE_KINDS) attempt[k] = false;
		attempt.financial = false;
		const out = sanitizeNotificationPrefs(attempt);
		expect(out.jobComplete).toBe(false);
		expect(Object.keys(out).sort()).toEqual(Object.keys(DEFAULT_NOTIFICATION_PREFS).sort());
	});
	it('ignores non-boolean and non-object input', () => {
		expect(sanitizeNotificationPrefs(null)).toEqual(DEFAULT_NOTIFICATION_PREFS);
		expect(sanitizeNotificationPrefs({ jobFailed: 'no' })).toEqual(DEFAULT_NOTIFICATION_PREFS);
	});
	it('classifies kinds', () => {
		expect(isFinancialNotice('payment_failed')).toBe(true);
		expect(isFinancialNotice('newsletter')).toBe(false);
	});
});

describe('cancel transitions', () => {
	const sched = { cancel_at_period_end: true, cancel_at: null };
	const none = { cancel_at_period_end: false, cancel_at: null };
	it('detects schedule via cancel_at_period_end', () => {
		expect(cancelTransition(sched, { cancel_at_period_end: false })).toBe('scheduled');
	});
	it('detects schedule via portal-style cancel_at', () => {
		expect(cancelTransition({ cancel_at_period_end: false, cancel_at: 1800000000 }, { cancel_at: null })).toBe('scheduled');
	});
	it('detects undo', () => {
		expect(cancelTransition(none, { cancel_at_period_end: true })).toBe('undone');
		expect(cancelTransition(none, { cancel_at: 1800000000 })).toBe('undone');
	});
	it('ignores unrelated updates and no-op flips', () => {
		expect(cancelTransition(sched, { default_payment_method: 'pm_1' })).toBeNull();
		expect(cancelTransition(sched, undefined)).toBeNull();
		// switching from period-end cancel to a fixed cancel_at is still scheduled
		expect(cancelTransition({ cancel_at_period_end: false, cancel_at: 1800000000 }, { cancel_at_period_end: true, cancel_at: null })).toBeNull();
	});
	it('isCancelScheduled', () => {
		expect(isCancelScheduled(none)).toBe(false);
		expect(isCancelScheduled({ cancel_at: 5 })).toBe(true);
	});
});

describe('invoiceSubscriptionId', () => {
	it('reads the current API shape (parent.subscription_details)', () => {
		expect(invoiceSubscriptionId({ parent: { subscription_details: { subscription: 'sub_new' } } })).toBe('sub_new');
	});
	it('reads the legacy shape and expanded objects', () => {
		expect(invoiceSubscriptionId({ subscription: 'sub_old' })).toBe('sub_old');
		expect(invoiceSubscriptionId({ parent: { subscription_details: { subscription: { id: 'sub_x' } } } })).toBe('sub_x');
	});
	it('returns null for one-off invoices', () => {
		expect(invoiceSubscriptionId({ parent: null })).toBeNull();
		expect(invoiceSubscriptionId({})).toBeNull();
	});
});

describe('billingBannerFor', () => {
	const base = { status: 'active', cancelAtPeriodEnd: false, pausedCollection: false, currentPeriodEnd: new Date('2027-01-10'), stripeSubscriptionId: 'sub_1' };
	it('is quiet for a healthy plan and for no subscription', () => {
		expect(billingBannerFor(base)).toBeNull();
		expect(billingBannerFor(null)).toBeNull();
		expect(billingBannerFor({ ...base, status: null })).toBeNull();
	});
	it('surfaces payment problems, cancellations, pauses and endings', () => {
		expect(billingBannerFor({ ...base, status: 'past_due' })?.kind).toBe('past_due');
		expect(billingBannerFor({ ...base, cancelAtPeriodEnd: true })?.kind).toBe('cancel_scheduled');
		expect(billingBannerFor({ ...base, pausedCollection: true })?.kind).toBe('paused');
		expect(billingBannerFor({ ...base, status: 'canceled' })).toMatchObject({ kind: 'ended', key: 'sub_1' });
	});
	it('an ended plan wins over a stale cancel flag', () => {
		expect(billingBannerFor({ ...base, status: 'canceled', cancelAtPeriodEnd: true })?.kind).toBe('ended');
	});
});

import { clearCancelParams } from './billing-notices';

describe('clearCancelParams', () => {
	it('sends only cancel_at_period_end when that is what is set (even if cancel_at is also reported)', () => {
		expect(clearCancelParams({ cancel_at_period_end: true, cancel_at: 1800000000 })).toEqual({ cancel_at_period_end: false });
	});
	it('clears a portal-style fixed cancel_at', () => {
		expect(clearCancelParams({ cancel_at_period_end: false, cancel_at: 1800000000 })).toEqual({ cancel_at: '' });
	});
	it('sends nothing when no cancellation is scheduled', () => {
		expect(clearCancelParams({ cancel_at_period_end: false, cancel_at: null })).toEqual({});
		expect(clearCancelParams({})).toEqual({});
	});
});
