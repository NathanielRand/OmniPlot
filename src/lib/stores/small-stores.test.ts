// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getIdToken = vi.hoisted(() => vi.fn());
const subscribeUserJobs = vi.hoisted(() => vi.fn());
vi.mock('$lib/firebase/client', () => ({ auth: { currentUser: { getIdToken } } }));
vi.mock('$lib/firebase/firestore', () => ({ subscribeUserJobs }));

const fetchMock = vi.fn();
const fresh = async <T>(path: string): Promise<T> => { vi.resetModules(); return (await import(/* @vite-ignore */ path)) as T; };

beforeEach(() => {
	fetchMock.mockReset();
	vi.stubGlobal('fetch', fetchMock);
	getIdToken.mockReset().mockResolvedValue('tok');
	subscribeUserJobs.mockReset();
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const ok = (body: unknown) => ({ ok: true, json: async () => body });

describe('fetch-once stores', () => {
	describe('plansStore', () => {
		it('serves defaults, fetches once, then serves live values', async () => {
			fetchMock.mockResolvedValue(ok({ lite: { cutsPerDay: 99 }, shopPlans: {} }));
			const { plansStore } = await import('./plansStore.svelte');
			const before = plansStore.settings;
			expect(before).toBeTruthy();
			expect(plansStore.loaded).toBe(false);
			await plansStore.load();
			expect(plansStore.loaded).toBe(true);
			expect(plansStore.settings.lite.cutsPerDay).toBe(99);
			plansStore.settings; plansStore.fill('x');
			expect(fetchMock).toHaveBeenCalledTimes(1);
		});
		it('keeps defaults on a failed fetch but still reports loaded', async () => {
			vi.resetModules();
			fetchMock.mockRejectedValue(new Error('offline'));
			const { plansStore } = await import('./plansStore.svelte');
			const defaults = plansStore.settings.lite.cutsPerDay;
			await plansStore.load();
			expect(plansStore.loaded).toBe(true);
			expect(plansStore.settings.lite.cutsPerDay).toBe(defaults);
		});
		it('ignores non-ok responses, and force reloads', async () => {
			vi.resetModules();
			fetchMock.mockResolvedValue({ ok: false, json: async () => ({}) });
			const { plansStore } = await import('./plansStore.svelte');
			await plansStore.load();
			await plansStore.load(true);
			expect(fetchMock).toHaveBeenCalledTimes(2);
		});
	});

	describe('platformStore', () => {
		it('loads flags and merges them over defaults', async () => {
			vi.resetModules();
			fetchMock.mockResolvedValue(ok({ flags: {} }));
			const { platformStore } = await import('./platformStore.svelte');
			expect(platformStore.loaded).toBe(false);
			await platformStore.load();
			expect(platformStore.loaded).toBe(true);
			expect(platformStore.flags).toBeTruthy();
			expect(fetchMock).toHaveBeenCalledWith('/api/settings/platform');
		});
		it('survives a network failure', async () => {
			vi.resetModules();
			fetchMock.mockRejectedValue(new Error('x'));
			const { platformStore } = await import('./platformStore.svelte');
			await platformStore.load();
			expect(platformStore.loaded).toBe(true);
		});
	});

	describe('patternOptionsStore', () => {
		it('loads, and accepts a freshly saved doc without another request', async () => {
			vi.resetModules();
			fetchMock.mockResolvedValue(ok({}));
			const { patternOptionsStore } = await import('./patternOptionsStore.svelte');
			await patternOptionsStore.load();
			expect(patternOptionsStore.loaded).toBe(true);
			const doc = patternOptionsStore.doc;
			patternOptionsStore.set(doc);
			expect(patternOptionsStore.doc).toBe(doc);
			expect(fetchMock).toHaveBeenCalledTimes(1);
		});
	});
});

describe('tooltipStore', () => {
	it('shows, and only the current owner can hide', async () => {
		vi.resetModules();
		const { tooltipStore } = await import('./tooltipStore.svelte');
		const a = {}; const b = {};
		const rect = { top: 1 } as DOMRect;
		tooltipStore.show({ text: 'hi', rect, side: 'bottom', owner: a });
		expect(tooltipStore).toMatchObject({ text: 'hi', side: 'bottom', visible: true });
		tooltipStore.show({ text: 'yo', rect, side: 'top', owner: b });
		tooltipStore.hide(a);
		expect(tooltipStore.visible).toBe(true);
		tooltipStore.hide(b);
		expect(tooltipStore.visible).toBe(false);
		tooltipStore.show({ text: 'z', rect, side: 'top', owner: a });
		tooltipStore.hide();
		expect(tooltipStore.visible).toBe(false);
	});
});

describe('supportStore', () => {
	it('reads counts with the user\'s token', async () => {
		vi.resetModules();
		fetchMock.mockResolvedValueOnce(ok({ attention: 3 })).mockResolvedValueOnce(ok({ counts: { needsReply: 2, new: 1, urgent: 4 } }));
		const { supportStore } = await import('./supportStore.svelte');
		await supportStore.refreshUser();
		await supportStore.refreshAdmin();
		expect(supportStore.userAttention).toBe(3);
		expect(supportStore.admin).toEqual({ needsReply: 2, new: 1, urgent: 4 });
		expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer tok');
	});
	it('does nothing without a token or on a failed response', async () => {
		vi.resetModules();
		const { supportStore } = await import('./supportStore.svelte');
		getIdToken.mockRejectedValueOnce(new Error('signed out'));
		await supportStore.refreshUser();
		expect(fetchMock).not.toHaveBeenCalled();
		fetchMock.mockResolvedValueOnce({ ok: false });
		await supportStore.refreshAdmin();
		expect(supportStore.admin).toEqual({ needsReply: 0, new: 0, urgent: 0 });
		fetchMock.mockRejectedValueOnce(new Error('net'));
		await supportStore.refreshUser();
		expect(supportStore.userAttention).toBe(0);
	});
	it('polls only while visible, refreshes on focus, and cleans up', async () => {
		vi.resetModules();
		vi.useFakeTimers();
		fetchMock.mockResolvedValue(ok({ attention: 1 }));
		const { supportStore } = await import('./supportStore.svelte');
		const stop = supportStore.watch('user');
		await vi.advanceTimersByTimeAsync(0);
		const base = fetchMock.mock.calls.length;
		Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
		await vi.advanceTimersByTimeAsync(90_000);
		expect(fetchMock.mock.calls.length).toBe(base);
		Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
		await vi.advanceTimersByTimeAsync(90_000);
		expect(fetchMock.mock.calls.length).toBe(base + 1);
		window.dispatchEvent(new Event('focus'));
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchMock.mock.calls.length).toBe(base + 2);
		stop();
		await vi.advanceTimersByTimeAsync(200_000);
		window.dispatchEvent(new Event('focus'));
		expect(fetchMock.mock.calls.length).toBe(base + 2);
	});
});

describe('cutJobStore', () => {
	it('subscribes once per user and exposes the live job list', async () => {
		vi.resetModules();
		const unsub = vi.fn();
		subscribeUserJobs.mockReturnValue(unsub);
		const { cutJobStore } = await import('./cutJobStore.svelte');
		cutJobStore.init('u1');
		cutJobStore.init('u1');
		expect(subscribeUserJobs).toHaveBeenCalledTimes(1);
		expect(cutJobStore.loading).toBe(true);
		subscribeUserJobs.mock.calls[0][1]([{ id: 'j1' }]);
		expect(cutJobStore.jobs).toEqual([{ id: 'j1' }]);
		expect(cutJobStore.loading).toBe(false);
	});
	it('switching users tears down the old subscription', async () => {
		vi.resetModules();
		const unsub = vi.fn();
		subscribeUserJobs.mockReturnValue(unsub);
		const { cutJobStore } = await import('./cutJobStore.svelte');
		cutJobStore.init('u1');
		cutJobStore.init('u2');
		expect(unsub).toHaveBeenCalledTimes(1);
		expect(subscribeUserJobs).toHaveBeenCalledTimes(2);
	});
	it('reports a friendly error and cleanup resets everything', async () => {
		vi.resetModules();
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const unsub = vi.fn();
		subscribeUserJobs.mockReturnValue(unsub);
		const { cutJobStore } = await import('./cutJobStore.svelte');
		cutJobStore.init('u1');
		subscribeUserJobs.mock.calls[0][3](new Error('perm'));
		expect(cutJobStore.error).toBe("Couldn't load your cut history.");
		expect(cutJobStore.loading).toBe(false);
		cutJobStore.cleanup();
		expect(unsub).toHaveBeenCalled();
		expect(cutJobStore).toMatchObject({ jobs: [], error: '', loading: false });
	});
});
