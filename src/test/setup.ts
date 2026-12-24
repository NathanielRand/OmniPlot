// Global test setup: DOM matchers (toBeInTheDocument, toHaveAttribute, ...) for
// component tests. Harmless in node-environment files.
import '@testing-library/jest-dom/vitest';

// Node 24 ships an experimental global `localStorage` that has no methods unless
// a --localstorage-file is given, and it shadows jsdom's. Replace it with a small
// in-memory Storage so component tests that persist things behave like a browser.
if (typeof window !== 'undefined' && typeof (globalThis as any).localStorage?.clear !== 'function') {
	const mem = new Map<string, string>();
	const storage = {
		get length() { return mem.size; },
		key: (i: number) => [...mem.keys()][i] ?? null,
		getItem: (k: string) => (mem.has(k) ? mem.get(k)! : null),
		setItem: (k: string, v: string) => void mem.set(k, String(v)),
		removeItem: (k: string) => void mem.delete(k),
		clear: () => mem.clear(),
	};
	Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
	Object.defineProperty(window, 'localStorage', { value: storage, configurable: true });
}
