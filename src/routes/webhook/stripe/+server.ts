import type { RequestHandler } from './$types';
import type Stripe from 'stripe';
import { stripe, connectedAccount } from '$lib/server/stripe';
import { STRIPE_CONNECTED_ACCOUNT_ID, STRIPE_WEBHOOK_SECRET } from '$env/static/private';
import { getAdminDb } from '$lib/server/firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import {
	sendCancellationEmail, sendPaymentActionRequiredEmail, sendPaymentFailedEmail, sendPlanEndedEmail,
	sendReactivatedEmail, sendReceiptEmail, sendRefundEmail, sendTrialEndingEmail, sendUpcomingRenewalEmail,
	sendUpgradeEmail,
} from '$lib/server/email';
import { cardLabelFor, planNameFor, sendFinancialNotice } from '$lib/server/billing-notify';
import { cancelTransition, invoiceSubscriptionId, isCancelScheduled } from '$lib/billing-notices';
import { attributeUid, chargeToRow, syncSubscriptionToFirestore, tierFromSubscription, upsertTransaction } from '$lib/server/stripe-ledger';
import { logServerError } from '$lib/server/log-error';

// Single endpoint for every Stripe event on this platform account and its
// connected account — avoids managing multiple webhooks in the Dashboard.
//
// Delivery is at-least-once and out of order, so every write below is a
// Firestore `set(..., { merge: true })` keyed by a Stripe object id, never
// `.update()` (which throws on a missing doc and would silently 200 out
// through the catch below).
export const POST: RequestHandler = async ({ request }) => {
	const sig  = request.headers.get('stripe-signature');
	const body = await request.text();

	if (!sig) {
		return new Response('Missing stripe-signature header', { status: 400 });
	}

	let event: Stripe.Event;
	try {
		event = stripe.webhooks.constructEvent(body, sig, STRIPE_WEBHOOK_SECRET);
	} catch (e) {
		console.error('[webhook] Signature verification failed:', e);
		// Persisted, not just console'd: a wrong STRIPE_WEBHOOK_SECRET silently
		// rejects every event (no tier grants, no ledger) and was invisible
		// from the admin error log.
		await logServerError(e, { source: 'webhook', route: 'stripe:signature', severity: 'error' });
		return new Response('Invalid signature', { status: 400 });
	}

	// Connect events carry `event.account`. This endpoint is registered on
	// the platform account, which also serves unrelated businesses — so
	// platform-level events (no `event.account`) are never OmniPlot's and
	// must not reach the ledger or user docs. Only our connected account's
	// events are processed.
	if (event.account !== STRIPE_CONNECTED_ACCOUNT_ID.trim()) {
		return new Response(JSON.stringify({ received: true, skipped: 'not the OmniPlot account' }), { status: 200 });
	}

	try {
		switch (event.type) {
			// ── Ledger: the source of truth for "what did we charge, when" ──────
			case 'charge.succeeded':
			case 'charge.failed':
			case 'charge.captured':
			case 'charge.updated':
				await onChargeEvent(event.data.object as Stripe.Charge);
				break;
			case 'charge.refunded':
				await onChargeEvent(event.data.object as Stripe.Charge);
				await onChargeRefunded(event.data.object as Stripe.Charge);
				break;

			case 'charge.dispute.created':
			case 'charge.dispute.updated':
			case 'charge.dispute.closed':
			case 'charge.dispute.funds_withdrawn':
			case 'charge.dispute.funds_reinstated':
				await onDisputeEvent(event.data.object as Stripe.Dispute);
				break;

			// ── Subscription lifecycle ───────────────────────────────────────────
			case 'checkout.session.completed':
				await onCheckoutComplete(event.data.object as Stripe.Checkout.Session);
				break;
			case 'customer.subscription.created':
			case 'customer.subscription.updated':
			// Self-service `pause_collection` changes fire as `.updated`, not
			// `.paused`/`.resumed` — those two only fire for the unrelated
			// "trial ends with no payment method" status. Handle both here;
			// `syncSubscriptionToFirestore` reads `sub.pause_collection`
			// directly rather than relying on which event type arrived.
			case 'customer.subscription.paused':
			case 'customer.subscription.resumed':
				await onSubscriptionUpdated(event.data.object as Stripe.Subscription, event);
				break;
			case 'customer.subscription.deleted':
				await onSubscriptionDeleted(event.data.object as Stripe.Subscription, event);
				break;
			case 'customer.subscription.trial_will_end':
				await onTrialWillEnd(event.data.object as Stripe.Subscription, event);
				break;

			// ── Invoices ──────────────────────────────────────────────────────────
			case 'invoice.payment_failed':
				await onPaymentFailed(event.data.object as Stripe.Invoice, event);
				break;
			case 'invoice.upcoming':
				await onInvoiceUpcoming(event.data.object as Stripe.Invoice, event);
				break;
			case 'invoice.paid':
				// `invoice.paid` supersedes the legacy `invoice.payment_succeeded`,
				// which we don't subscribe to — subscribing to both would send
				// Connor's replacement flow two receipt emails per invoice.
				await onInvoicePaid(event.data.object as Stripe.Invoice);
				break;
			case 'invoice.payment_action_required':
				await onPaymentActionRequired(event.data.object as Stripe.Invoice, event);
				break;

			// ── No current handler — acknowledged so Stripe stops retrying,
			//    logged so adding a handler later is a one-line move above. ──────
			case 'charge.expired':
			case 'charge.pending':
			case 'charge.refund.updated':
			case 'entitlements.active_entitlement_summary.updated':
			case 'invoice.created':
			case 'invoice.finalized':
			case 'invoice.finalization_failed':
			case 'invoice.updated':
			case 'payment_intent.created':
			case 'payment_intent.succeeded':
			case 'subscription_schedule.aborted':
			case 'subscription_schedule.canceled':
			case 'subscription_schedule.completed':
			case 'subscription_schedule.created':
			case 'subscription_schedule.expiring':
			case 'subscription_schedule.released':
			case 'subscription_schedule.updated':
				break;

			default:
				console.log(`[webhook] Unhandled event type: ${event.type}`);
		}
	} catch (e) {
		console.error(`[webhook] Handler error for ${event.type}:`, e);
		await logServerError(e, {
			source: 'webhook',
			route: `stripe:${event.type}`,
			meta: { eventId: event.id },
			severity: 'error',
		});
		// Ledger/subscription writes are idempotent, so a 500 here just makes
		// Stripe retry — safe, and necessary, since a swallowed failure is
		// exactly how Connor's charge went missing in the first place.
		return new Response(JSON.stringify({ received: true, error: String(e) }), { status: 500 });
	}

	// Receipt of a fully processed event. The billing health check uses these to
	// tell OmniPlot's own deliveries apart from other apps' endpoints on the
	// shared platform account (whose failures also leave events "pending").
	await getAdminDb().collection('webhookReceipts').doc(event.id)
		.set({ type: event.type, receivedAt: Date.now() })
		.catch((e) => console.error('[webhook] receipt write failed:', e));

	return new Response(JSON.stringify({ received: true }), { status: 200 });
};

// A transient send failure must surface as a 500 so Stripe redelivers the
// event — the state writes and notice claims are idempotent, so a retry is safe.
async function notify(opts: Parameters<typeof sendFinancialNotice>[0]) {
	const outcome = await sendFinancialNotice(opts);
	if (outcome === 'failed') throw new Error(`Financial notice '${opts.kind}' could not be sent (will retry)`);
}

// ─── charge.* ──────────────────────────────────────────────────────────────────
async function onChargeEvent(charge: Stripe.Charge) {
	const uid = await attributeUid(charge);
	await upsertTransaction(chargeToRow(charge, uid));
}

// ─── charge.refunded (email side-effect; ledger status handled in onChargeEvent) ──
async function onChargeRefunded(charge: Stripe.Charge) {
	const customerId = typeof charge.customer === 'string' ? charge.customer : charge.customer?.id;
	if (!customerId) return;

	// Legacy dedupe record from before refunds went through sendFinancialNotice.
	if ((await getAdminDb().doc(`refundEmails/${charge.id}`).get()).exists) return;

	const result = await getAdminDb()
		.collection('users')
		.where('subscription.stripeCustomerId', '==', customerId)
		.limit(1)
		.get();
	// Team subscriptions bill the org's own customer — notify its owner.
	const orgResult = result.empty
		? await getAdminDb().collection('orgs').where('stripeCustomerId', '==', customerId).limit(1).get()
		: null;
	if (result.empty && orgResult?.empty) return;
	const refundTarget = result.empty ? { orgId: orgResult!.docs[0].id } : { uid: result.docs[0].id };

	// Keyed per charge + refunded amount so a later partial refund on the same
	// charge is announced, but a redelivery of the same event is not.
	await notify({
		kind: 'refund',
		key: `refund_${charge.id}_${charge.amount_refunded ?? 0}`,
		...refundTarget,
		customerId,
		send: (to, name) => sendRefundEmail(to, name, (charge.amount_refunded ?? 0) / 100, charge.currency ?? 'usd'),
	});
}

// ─── charge.dispute.* ──────────────────────────────────────────────────────────
async function onDisputeEvent(dispute: Stripe.Dispute) {
	const chargeId = typeof dispute.charge === 'string' ? dispute.charge : dispute.charge.id;
	await getAdminDb().doc(`transactions/${chargeId}`).set(
		{
			status:         'disputed',
			disputeId:      dispute.id,
			disputeStatus:  dispute.status,
			disputeAmount:  dispute.amount,
			updatedAt:      FieldValue.serverTimestamp(),
		},
		{ merge: true },
	);
}

// ─── checkout.session.completed ───────────────────────────────────────────────
async function onCheckoutComplete(session: Stripe.Checkout.Session) {
	if (session.mode !== 'subscription') return;

	const { uid, type, orgId, tier, plan } = session.metadata ?? {};
	if (!uid) return;

	const sub          = await stripe.subscriptions.retrieve(session.subscription as string, {}, connectedAccount);
	const item         = sub.items.data[0];
	const periodEnd    = item?.current_period_end ? new Date(item.current_period_end * 1000) : null;
	const unitAmount   = item?.price.unit_amount ?? 0;
	const currency     = item?.price.currency ?? 'usd';

	if (type === 'org' && orgId) {
		// Shared writer — plan/seats derived from the price, real status
		// (not a hardcoded 'active'), and the sub id stored for later guards.
		await syncSubscriptionToFirestore({ ...sub, metadata: { ...(session.metadata ?? {}), ...(sub.metadata ?? {}) } });

		// Purchase confirmation to the user who ran checkout.
		const planLabel = plan ? plan.charAt(0).toUpperCase() + plan.slice(1) : 'Team';
		await notify({
			kind: 'purchase_confirmation', key: `upgrade_${session.id}`, uid,
			customerId: typeof sub.customer === 'string' ? sub.customer : sub.customer.id,
			send: (to, name) => sendUpgradeEmail(to, name, planLabel, unitAmount / 100, currency, periodEnd ?? new Date()),
		});
	} else {
		// Same writer as customer.subscription.* — tier is derived from the
		// price actually purchased (not trusted from metadata or defaulted),
		// and `trialing` counts as entitled. Previously this branch wrote
		// `tier || 'lite'` + a hardcoded status of 'active' independently of
		// the sync, so the two could disagree depending on delivery order.
		// Session metadata is merged under the sub's so a subscription
		// missing its own copy (older checkouts) still resolves to the user.
		await syncSubscriptionToFirestore({ ...sub, metadata: { ...(session.metadata ?? {}), ...(sub.metadata ?? {}) } });

		// Purchase confirmation. Goes through the shared recipient lookup so
		// phone-signin / email-less profiles still receive it.
		const paidTier  = (await tierFromSubscription(sub)) ?? tier ?? '';
		const tierLabel = paidTier ? paidTier.charAt(0).toUpperCase() + paidTier.slice(1) : 'your plan';
		await notify({
			kind: 'purchase_confirmation', key: `upgrade_${session.id}`, uid,
			customerId: typeof sub.customer === 'string' ? sub.customer : sub.customer.id,
			send: (to, name) => sendUpgradeEmail(to, name, tierLabel, unitAmount / 100, currency, periodEnd ?? new Date()),
		});
	}
}

// ─── customer.subscription.* ──────────────────────────────────────────────────
function subOwner(sub: Stripe.Subscription): { uid: string | null; orgId: string | null } {
	const { uid, type, orgId } = sub.metadata ?? {};
	return { uid: uid ?? null, orgId: type === 'org' && orgId ? orgId : null };
}

function customerIdOf(sub: Stripe.Subscription): string {
	return typeof sub.customer === 'string' ? sub.customer : sub.customer.id;
}

function periodEndOf(sub: Stripe.Subscription): Date {
	if (sub.cancel_at) return new Date(sub.cancel_at * 1000);
	const end = sub.items.data[0]?.current_period_end;
	return end ? new Date(end * 1000) : new Date();
}

async function onSubscriptionUpdated(sub: Stripe.Subscription, event: Stripe.Event) {
	const wrote = await syncSubscriptionToFirestore(sub);
	if (!wrote || event.type !== 'customer.subscription.updated') return;

	// Fired from the portal, the in-app buttons and admin tools alike — keying
	// off Stripe's own transition means every path gets exactly one email.
	const change = cancelTransition(sub, event.data.previous_attributes as Record<string, unknown> | undefined);
	if (!change) return;

	const { uid, orgId } = subOwner(sub);
	const plan = planNameFor(sub);
	const customerId = customerIdOf(sub);

	if (change === 'scheduled') {
		await notify({
			kind: 'cancel_scheduled', key: `cancel_scheduled_${event.id}`, uid, orgId, customerId,
			send: (to, name) => sendCancellationEmail(to, name, plan, periodEndOf(sub)),
		});
	} else {
		await notify({
			kind: 'reactivated', key: `reactivated_${event.id}`, uid, orgId, customerId,
			send: (to, name) => sendReactivatedEmail(to, name, plan, periodEndOf(sub)),
		});
	}
}

async function onSubscriptionDeleted(sub: Stripe.Subscription, event: Stripe.Event) {
	// Routed through the shared sync (users AND orgs) so deleting a STALE
	// subscription can't knock a paying user or team back to free. A stale or
	// already-deleted-account sync returns false — and sends nothing.
	const wrote = await syncSubscriptionToFirestore(sub);
	if (!wrote) return;

	const { uid, orgId } = subOwner(sub);
	await notify({
		kind: 'plan_ended', key: `plan_ended_${sub.id}`, uid, orgId, customerId: customerIdOf(sub),
		send: (to, name) => sendPlanEndedEmail(to, name, planNameFor(sub), sub.ended_at ? new Date(sub.ended_at * 1000) : new Date(event.created * 1000)),
	});
}

async function onTrialWillEnd(sub: Stripe.Subscription, _event: Stripe.Event) {
	const trialEnd = sub.trial_end;
	if (!trialEnd) return;
	const { uid, orgId } = subOwner(sub);
	const price = sub.items.data[0]?.price;
	// Don't promise a charge that won't happen.
	const willCharge = !isCancelScheduled(sub) && !sub.pause_collection;
	await notify({
		kind: 'trial_ending', key: `trial_ending_${sub.id}_${trialEnd}`, uid, orgId, customerId: customerIdOf(sub),
		send: (to, name) => sendTrialEndingEmail(
			to, name, planNameFor(sub), new Date(trialEnd * 1000),
			willCharge && price?.unit_amount != null ? price.unit_amount / 100 : null,
			price?.currency ?? 'usd',
		),
	});
}

// ─── invoice.* ────────────────────────────────────────────────────────────────
async function subscriptionForInvoice(invoice: Stripe.Invoice): Promise<Stripe.Subscription | null> {
	const subId = invoiceSubscriptionId(invoice);
	return subId ? stripe.subscriptions.retrieve(subId, {}, connectedAccount) : null;
}

async function onInvoiceUpcoming(invoice: Stripe.Invoice, event: Stripe.Event) {
	const sub = await subscriptionForInvoice(invoice);
	if (!sub) return;
	// Nothing will be charged: cancelling, paused, or a $0 invoice.
	if (sub.pause_collection) return;
	if ((invoice.amount_due ?? 0) <= 0) return;

	const { uid, orgId } = subOwner(sub);
	const chargeAt = invoice.next_payment_attempt ?? invoice.period_end ?? Math.floor(Date.now() / 1000);
	// A cancellation at/before the charge means no charge is coming; one
	// scheduled for LATER (a fixed cancel_at past this renewal) still charges.
	if (sub.cancel_at_period_end || (sub.cancel_at != null && sub.cancel_at <= chargeAt)) return;
	const card = await cardLabelFor(sub);
	await notify({
		kind: 'upcoming_renewal', key: `upcoming_${event.id}`, uid, orgId, customerId: customerIdOf(sub),
		send: (to, name) => sendUpcomingRenewalEmail(
			to, name, planNameFor(sub), invoice.amount_due / 100, invoice.currency ?? 'usd', new Date(chargeAt * 1000), card,
		),
	});
}

async function onPaymentActionRequired(invoice: Stripe.Invoice, event: Stripe.Event) {
	const sub = await subscriptionForInvoice(invoice);
	if (!sub) return;
	const { uid, orgId } = subOwner(sub);
	await notify({
		kind: 'payment_action_required', key: `action_${invoice.id ?? event.id}`, uid, orgId, customerId: customerIdOf(sub),
		send: (to, name) => sendPaymentActionRequiredEmail(
			to, name, planNameFor(sub), (invoice.amount_due ?? 0) / 100, invoice.currency ?? 'usd', invoice.hosted_invoice_url ?? null,
		),
	});
}

async function onPaymentFailed(invoice: Stripe.Invoice, event: Stripe.Event) {
	const sub = await subscriptionForInvoice(invoice);
	if (!sub) return;

	const { uid, orgId } = subOwner(sub);
	if (!uid) return;

	// Reconcile from the subscription as it is NOW rather than blindly writing
	// `past_due`: this event can land after the sub was canceled/replaced (or on
	// a failed first checkout), and must not mark a dead plan as past due. The
	// sync also refuses stale subscriptions.
	const wrote = await syncSubscriptionToFirestore(sub);
	if (!wrote) return;
	if (sub.status !== 'past_due' && sub.status !== 'active') return;

	// One notice per failed attempt (Stripe retries on a schedule) — each
	// attempt has a different `attempt_count`, redeliveries of one don't.
	const card = await cardLabelFor(sub);
	await notify({
		kind: 'payment_failed', key: `failed_${invoice.id ?? event.id}_${invoice.attempt_count ?? 0}`, uid, orgId, customerId: customerIdOf(sub),
		send: (to, name) => sendPaymentFailedEmail(
			to, name, planNameFor(sub), (invoice.amount_due ?? 0) / 100, invoice.currency ?? 'usd',
			invoice.next_payment_attempt ? new Date(invoice.next_payment_attempt * 1000) : null, card,
		),
	});
}

async function onInvoicePaid(invoice: Stripe.Invoice) {
	// Skip subscription_create — the checkout/upgrade flow already handles that
	if (invoice.billing_reason === 'subscription_create') return;
	// Nothing was charged (trial start, 100% credit) — nothing to receipt.
	if ((invoice.amount_paid ?? 0) <= 0) return;

	const sub = await subscriptionForInvoice(invoice);
	if (!sub) return;
	const { uid, orgId } = subOwner(sub);
	if (!uid) return;

	// Legacy dedupe record from before receipts went through sendFinancialNotice.
	if (invoice.id && (await getAdminDb().doc(`receipts/${invoice.id}`).get()).exists) return;

	const lineItem  = invoice.lines?.data?.[0];
	const planName  = lineItem?.description ?? planNameFor(sub, 'your plan');
	const periodEnd = new Date((invoice.period_end ?? 0) * 1000);

	await notify({
		kind: 'receipt', key: `receipt_${invoice.id}`, uid, orgId, customerId: customerIdOf(sub),
		send: (to, name) => sendReceiptEmail(
			to, name, invoice.amount_paid / 100, invoice.currency ?? 'usd', planName, invoice.invoice_pdf ?? null, periodEnd,
		),
	});
}
