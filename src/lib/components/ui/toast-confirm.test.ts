// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/svelte';
import { tick } from 'svelte';

vi.mock('$lib/firebase/client', () => ({ auth: {}, db: {} }));
vi.mock('$lib/firebase/firestore', () => ({}));

import { toastStore, confirmStore } from '$lib/stores';
import Toast from './Toast.svelte';
import ConfirmModal from './ConfirmModal.svelte';

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('toastStore', () => {
	beforeEach(() => { vi.useFakeTimers(); toastStore.items.slice().forEach((t) => toastStore.remove(t.id)); });
	it('adds typed toasts and auto-dismisses them (errors linger longer)', () => {
		toastStore.success('Saved');
		const e = toastStore.error('Failed', 'Try again');
		expect(toastStore.items.map((t) => t.type)).toEqual(['success', 'error']);
		vi.advanceTimersByTime(3500);
		expect(toastStore.items.map((t) => t.id)).toEqual([e]);
		vi.advanceTimersByTime(2500);
		expect(toastStore.items).toEqual([]);
	});
	it('keeps sticky toasts (duration 0) until removed', () => {
		const id = toastStore.add({ type: 'info', title: 'Sticky', duration: 0 });
		vi.advanceTimersByTime(60_000);
		expect(toastStore.items).toHaveLength(1);
		toastStore.remove(id);
		expect(toastStore.items).toHaveLength(0);
	});
	it('offers warning and info helpers', () => {
		toastStore.warning('w'); toastStore.info('i');
		expect(toastStore.items.map((t) => t.type)).toEqual(['warning', 'info']);
	});
});

describe('Toast component', () => {
	beforeEach(() => { toastStore.items.slice().forEach((t) => toastStore.remove(t.id)); });
	it('renders toasts with title, message and action, and lets you dismiss', async () => {
		const fn = vi.fn();
		render(Toast);
		toastStore.add({ type: 'warning', title: 'Heads up', message: 'Details here', duration: 0, action: { label: 'Undo', fn } });
		await tick();
		expect(screen.getByText('Heads up')).toBeInTheDocument();
		expect(screen.getByText('Details here')).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
		expect(fn).toHaveBeenCalled();
		await fireEvent.click(screen.getByLabelText('Dismiss'));
		await tick();
		expect(screen.queryByText('Heads up')).toBeNull();
	});
});

describe('confirmStore + ConfirmModal', () => {
	beforeEach(() => confirmStore.resolve(false));
	it('renders nothing when idle', () => {
		render(ConfirmModal);
		expect(screen.queryByRole('alertdialog')).toBeNull();
	});
	it('resolves true on confirm with custom labels and shows details', async () => {
		render(ConfirmModal);
		const answer = confirmStore.ask({ title: 'Delete it?', message: 'Gone forever', confirmLabel: 'Delete', variant: 'danger', details: [{ label: 'Items', value: '3' }] });
		await tick();
		expect(screen.getByRole('alertdialog')).toHaveAccessibleName('Delete it?');
		expect(screen.getByText('Gone forever')).toBeInTheDocument();
		expect(screen.getByText('Items')).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
		expect(await answer).toBe(true);
		await tick();
		expect(screen.queryByRole('alertdialog')).toBeNull();
	});
	it('resolves false on cancel, Escape and backdrop click', async () => {
		render(ConfirmModal);
		let a = confirmStore.ask({ title: 'A' });
		await tick();
		await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
		expect(await a).toBe(false);
		a = confirmStore.ask({ title: 'B' });
		await tick();
		await fireEvent.keyDown(window, { key: 'Escape' });
		expect(await a).toBe(false);
		a = confirmStore.ask({ title: 'C' });
		await tick();
		await fireEvent.click(screen.getByRole('presentation'));
		expect(await a).toBe(false);
	});
	it('a new request cancels one already pending', async () => {
		const first = confirmStore.ask({ title: 'One' });
		const second = confirmStore.ask({ title: 'Two' });
		expect(await first).toBe(false);
		confirmStore.resolve(true);
		expect(await second).toBe(true);
	});
	it('type-to-confirm keeps the button disabled until the exact text is typed', async () => {
		render(ConfirmModal);
		const answer = confirmStore.ask({ title: 'Wipe', typeToConfirm: 'DELETE', confirmLabel: 'Wipe' });
		await tick();
		const btn = screen.getByRole('button', { name: 'Wipe' });
		expect(btn).toBeDisabled();
		const input = screen.getByRole('textbox');
		await fireEvent.input(input, { target: { value: 'delete' } });
		expect(btn).toBeDisabled();
		await fireEvent.input(input, { target: { value: ' DELETE ' } });
		expect(btn).toBeEnabled();
		await fireEvent.keyDown(input, { key: 'Enter' });
		expect(await answer).toBe(true);
	});
});
