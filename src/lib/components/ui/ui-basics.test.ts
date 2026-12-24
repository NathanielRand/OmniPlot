// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';

const state = vi.hoisted(() => ({ user: null as any }));
const getShop = vi.hoisted(() => vi.fn());
const getOrg = vi.hoisted(() => vi.fn());
vi.mock('$lib/stores', () => ({ userStore: { get user() { return state.user; } } }));
vi.mock('$lib/firebase/firestore', () => ({ getShop, getOrg }));

import Button from './Button.svelte';
import Badge from './Badge.svelte';
import Spinner from './Spinner.svelte';
import BillingStatusBanner from './BillingStatusBanner.svelte';

const text = (t: string) => createRawSnippet(() => ({ render: () => `<span>${t}</span>` }));
afterEach(cleanup);

describe('Button', () => {
	it('renders a button with variant and size classes', () => {
		render(Button, { children: text('Save Changes'), variant: 'danger', size: 'lg' });
		const b = screen.getByRole('button', { name: 'Save Changes' });
		expect(b.className).toContain('btn--danger');
		expect(b.className).toContain('btn--lg');
		expect(b).toHaveAttribute('type', 'button');
	});
	it('fires onclick', async () => {
		const onclick = vi.fn();
		render(Button, { children: text('Go'), onclick });
		await fireEvent.click(screen.getByRole('button'));
		expect(onclick).toHaveBeenCalledOnce();
	});
	it('is disabled while loading and shows a spinner', () => {
		const { container } = render(Button, { children: text('Go'), loading: true });
		expect(screen.getByRole('button')).toBeDisabled();
		expect(container.querySelector('.btn__spinner')).toBeTruthy();
	});
	it('is disabled when asked', () => {
		render(Button, { children: text('Go'), disabled: true });
		expect(screen.getByRole('button')).toBeDisabled();
	});
	it('renders a link when given an href and marks it aria-disabled', () => {
		render(Button, { children: text('Docs'), href: '/docs', disabled: true });
		const a = screen.getByRole('link', { name: 'Docs' });
		expect(a).toHaveAttribute('href', '/docs');
		expect(a).toHaveAttribute('aria-disabled', 'true');
	});
	it('passes extra attributes and custom classes through', () => {
		render(Button, { children: text('Go'), class: 'extra', 'data-testid': 'b', type: 'submit' });
		const b = screen.getByTestId('b');
		expect(b.className).toContain('extra');
		expect(b).toHaveAttribute('type', 'submit');
	});
});

describe('Badge', () => {
	it('renders content with variant, size and optional dot', () => {
		const { container } = render(Badge, { children: text('Pro'), variant: 'pro', size: 'md', dot: true });
		expect(screen.getByText('Pro')).toBeInTheDocument();
		expect(container.querySelector('.badge--pro.badge--md')).toBeTruthy();
		expect(container.querySelector('.badge__dot')).toBeTruthy();
	});
	it('defaults to the neutral small badge with no dot', () => {
		const { container } = render(Badge, { children: text('x') });
		expect(container.querySelector('.badge--default.badge--sm')).toBeTruthy();
		expect(container.querySelector('.badge__dot')).toBeNull();
	});
});

describe('Spinner', () => {
	it('is decorative and sized by prop', () => {
		const { container } = render(Spinner, { size: 20 });
		const s = container.querySelector('.spin') as HTMLElement;
		expect(s).toHaveAttribute('aria-hidden', 'true');
		expect(s.getAttribute('style')).toContain('20px');
	});
});

describe('BillingStatusBanner', () => {
	const future = () => new Date(Date.now() + 10 * 86400_000);
	const sub = (over: Record<string, unknown>) => ({ status: 'active', currentPeriodEnd: future(), ...over });
	beforeEach(() => {
		localStorage.clear();
		state.user = { tier: 'pro', subscription: sub({}) };
		getShop.mockReset(); getOrg.mockReset();
	});

	it('shows nothing for a healthy subscription', () => {
		const { container } = render(BillingStatusBanner);
		expect(container.querySelector('.billing-banner')).toBeNull();
	});
	it('shows an urgent, undismissable banner when payment failed', () => {
		state.user = { tier: 'pro', subscription: sub({ status: 'past_due' }) };
		render(BillingStatusBanner);
		expect(screen.getByRole('alert')).toHaveTextContent('Your payment failed.');
		expect(screen.getByRole('link', { name: 'Update Payment' })).toHaveAttribute('href', '/settings?tab=billing');
		expect(screen.queryByLabelText('Dismiss')).toBeNull();
	});
	it('shows the end date and an undo action for a scheduled cancellation', () => {
		state.user = { tier: 'pro', subscription: sub({ cancelAtPeriodEnd: true }) };
		render(BillingStatusBanner);
		expect(screen.getByRole('status')).toHaveTextContent(/set to cancel on/);
		expect(screen.getByRole('link', { name: 'Undo Cancellation' })).toBeInTheDocument();
	});
	it('can be dismissed, and stays dismissed across renders', async () => {
		state.user = { tier: 'pro', subscription: sub({ cancelAtPeriodEnd: true }) };
		const { container, unmount } = render(BillingStatusBanner);
		await fireEvent.click(screen.getByLabelText('Dismiss'));
		expect(container.querySelector('.billing-banner')).toBeNull();
		expect(JSON.parse(localStorage.getItem('omniplot.billingBanner.dismissed')!)).toHaveLength(1);
		unmount();
		const again = render(BillingStatusBanner);
		await Promise.resolve();
		expect(again.container.querySelector('.billing-banner')).toBeNull();
	});
	it('offers to resubscribe once the subscription has ended', () => {
		state.user = { tier: 'free', subscription: sub({ status: 'canceled' }) };
		render(BillingStatusBanner);
		expect(screen.getByText('Your subscription has ended.')).toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'Resubscribe' })).toBeInTheDocument();
	});
	it('shows team billing problems to the team owner only', async () => {
		state.user = { tier: 'free', shopId: 's1', shopRole: 'owner', subscription: null };
		getShop.mockResolvedValue({ orgId: 'o1' });
		getOrg.mockResolvedValue({ subscriptionStatus: 'past_due' });
		render(BillingStatusBanner);
		expect(await screen.findByText("Your team's payment failed.")).toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'Update Payment' })).toHaveAttribute('href', '/settings?tab=team');
		cleanup();
		getShop.mockClear();
		state.user = { tier: 'free', shopId: 's1', shopRole: 'tech', subscription: null };
		const r = render(BillingStatusBanner);
		await Promise.resolve();
		expect(getShop).not.toHaveBeenCalled();
		expect(r.container.querySelector('.billing-banner')).toBeNull();
	});
});
