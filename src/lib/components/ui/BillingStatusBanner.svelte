<script lang="ts">
	import { userStore } from "$lib/stores";
	import { billingBannerFor } from "$lib/billing-notices";
	import { getShop, getOrg } from "$lib/firebase/firestore";
	import type { Organization } from "$lib/types";

	// In-app counterpart to the financial emails. Derived straight from the live
	// user doc (already a realtime listener), so it can't drift from the real
	// subscription state and there's nothing stored to go stale. Payment
	// problems can't be dismissed; informational states can.
	// Team owners also see their team's billing state (members don't — it isn't
	// theirs to fix).
	let org = $state<Organization | null>(null);
	$effect(() => {
		const u = userStore.user;
		if (u?.shopRole !== "owner" || !u.shopId) { org = null; return; }
		getShop(u.shopId)
			.then((s) => (s?.orgId ? getOrg(s.orgId) : null))
			.then((o) => (org = o))
			.catch(() => (org = null));
	});

	const userBanner = $derived(billingBannerFor(userStore.user?.subscription, { tier: userStore.user?.tier }));
	const orgBanner = $derived(
		org ? billingBannerFor(
			{ status: org.subscriptionStatus, cancelAtPeriodEnd: org.cancelAtPeriodEnd, currentPeriodEnd: org.currentPeriodEnd },
			{ scope: "org" },
		) : null,
	);
	// Personal state first; fall back to the team's.
	const banner = $derived(userBanner ?? orgBanner);

	const DISMISS_KEY = "omniplot.billingBanner.dismissed";
	let dismissed = $state<string[]>([]);
	$effect(() => {
		try { dismissed = JSON.parse(localStorage.getItem(DISMISS_KEY) ?? "[]"); } catch { dismissed = []; }
	});

	// Re-keyed per state + date so a *new* cancellation re-shows after an old one was dismissed.
	const key = $derived(
		!banner ? null
		: banner.kind === "ended" ? `ended:${banner.key}`
		: banner.kind === "cancel_scheduled" ? `cancel:${banner.scope}:${banner.endsOn.toISOString().slice(0, 10)}`
		: null,
	);
	const visible = $derived(!!banner && (!key || !dismissed.includes(key)));

	function dismiss() {
		if (!key) return;
		dismissed = [...dismissed, key].slice(-20);
		try { localStorage.setItem(DISMISS_KEY, JSON.stringify(dismissed)); } catch { /* private mode */ }
	}

	const fmt = (d: Date) => d.toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" });
</script>

{#if banner && visible}
	<div class="billing-banner billing-banner--{banner.kind}" role={banner.kind === "past_due" ? "alert" : "status"}>
		<svg class="billing-banner__icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
			<circle cx="12" cy="12" r="10" /><path d="M12 8v4M12 16h.01" />
		</svg>
		<p class="billing-banner__text">
			{#if banner.kind === "past_due"}
				<strong>{banner.scope === "org" ? "Your team's payment failed." : "Your payment failed."}</strong> Update your payment method to keep {banner.scope === "org" ? "your team's" : "your"} plan active.
			{:else if banner.kind === "cancel_scheduled"}
				<strong>{banner.scope === "org" ? "Your team plan is" : "Your plan is"} set to cancel on {fmt(banner.endsOn)}.</strong> {banner.scope === "org" ? "Your team keeps" : "You keep"} full access until then.
			{:else if banner.kind === "paused"}
				<strong>Billing is paused.</strong> You're on the Free plan until you resume.
			{:else}
				<strong>Your subscription has ended.</strong> You're on the Free plan and won't be charged again.
			{/if}
		</p>
		<a class="billing-banner__action" href={banner.scope === "org" ? "/settings?tab=team" : "/settings?tab=billing"}>
			{banner.kind === "past_due" ? "Update Payment" : banner.kind === "cancel_scheduled" ? "Undo Cancellation" : banner.kind === "paused" ? "Resume Plan" : "Resubscribe"}
		</a>
		{#if key}
			<button class="billing-banner__close" onclick={dismiss} aria-label="Dismiss">
				<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" width="12" height="12"><path d="M18 6L6 18M6 6l12 12" /></svg>
			</button>
		{/if}
	</div>
{/if}

<style>
	.billing-banner {
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 8px 16px;
		font-size: 0.8125rem;
		color: var(--text-primary);
		background: color-mix(in srgb, var(--color-warning) 12%, var(--bg-surface));
		border-bottom: 1px solid color-mix(in srgb, var(--color-warning) 40%, var(--border-default));
	}
	.billing-banner--past_due {
		background: color-mix(in srgb, var(--color-danger, #ff4d6d) 12%, var(--bg-surface));
		border-bottom-color: color-mix(in srgb, var(--color-danger, #ff4d6d) 45%, var(--border-default));
	}
	.billing-banner__icon { flex-shrink: 0; }
	.billing-banner__text { margin: 0; flex: 1; min-width: 0; line-height: 1.4; color: var(--text-secondary); }
	.billing-banner__text strong { color: var(--text-primary); }
	.billing-banner__action { flex-shrink: 0; font-weight: 600; color: var(--text-brand); white-space: nowrap; }
	.billing-banner__close {
		flex-shrink: 0; width: 22px; height: 22px; display: flex; align-items: center; justify-content: center;
		border: none; border-radius: var(--radius-sm); background: none; color: var(--text-tertiary); cursor: pointer;
	}
	.billing-banner__close:hover { background: var(--interactive-hover); color: var(--text-primary); }
</style>
