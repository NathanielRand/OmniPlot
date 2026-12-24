import { describe, it, expect } from 'vitest';
import { getCompatibilityStatus, compatLabel, dedupeDiscovered, matchPortToPreset } from './plotter-detect';

describe('getCompatibilityStatus', () => {
	it('is ok comfortably inside the limit', () => expect(getCompatibilityStatus(610, 15)).toBe('ok'));
	it('is tight within 5% of the limit and ok exactly at 95%', () => {
		expect(getCompatibilityStatus(1000, 38.5 / 1.0 * 1)).toBe('tight');
		expect(getCompatibilityStatus(1000, (950 / 25.4))).toBe('ok');
	});
	it('fits exactly at the limit but overflows past it', () => {
		expect(getCompatibilityStatus(254, 10)).toBe('tight');
		expect(getCompatibilityStatus(254, 10.01)).toBe('overflow');
	});
	it('labels each status', () => {
		expect(compatLabel('ok')).toBe('Compatible');
		expect(compatLabel('tight')).toBe('Near limit');
		expect(compatLabel('overflow')).toBe('Too wide');
	});
});

describe('matchPortToPreset', () => {
	it('returns null with no ids', () => expect(matchPortToPreset()).toBeNull());
	it('explains an unknown vendor, hex-formatted', () => {
		const m = matchPortToPreset(0xffff, 0x1)!;
		expect(m.confidence).toBe('generic');
		expect(m.detail).toContain('VID FFFF:PID 0001');
	});
	it('still works with only a product id', () => {
		expect(matchPortToPreset(undefined, 5)!.detail).toBe('USB device — no vendor ID available');
	});
});

describe('dedupeDiscovered', () => {
	const usb = (o: object = {}) => ({ source: 'usb' as const, ...o });
	const agent = (o: object = {}) => ({ source: 'agent' as const, ...o });
	it('keeps unrelated devices', () => {
		const list = [usb({ vendorId: 1, productId: 1 }), agent({ vendorId: 2, productId: 2 })];
		expect(dedupeDiscovered(list)).toHaveLength(2);
	});
	it('folds a USB card with the same VID:PID into the agent card', () => {
		const out = dedupeDiscovered([usb({ vendorId: 1, productId: 2 }), agent({ vendorId: 1, productId: 2, manufacturer: 'Roland' })]);
		expect(out).toHaveLength(1);
		expect(out[0].source).toBe('agent');
	});
	it('never merges two identical cutters', () => {
		const out = dedupeDiscovered([usb({ vendorId: 1, productId: 2 }), usb({ vendorId: 1, productId: 2 }), agent({ vendorId: 1, productId: 2 })]);
		expect(out).toHaveLength(3);
	});
	it('folds a no-VID card into the only VID card, preserving connected status', () => {
		const keeper = usb({ vendorId: 1, productId: 2 });
		const out = dedupeDiscovered([usb({ status: 'connected' }), keeper]);
		expect(out).toHaveLength(1);
		expect((out[0] as any).status).toBe('connected');
	});
	it('does not fold a no-VID card when there are several VID cards', () => {
		const out = dedupeDiscovered([usb(), usb({ vendorId: 1, productId: 1 }), usb({ vendorId: 2, productId: 2 })]);
		expect(out).toHaveLength(3);
	});
	it('does not mutate its input list', () => {
		const list = [usb({ vendorId: 1, productId: 2 }), agent({ vendorId: 1, productId: 2 })];
		dedupeDiscovered(list);
		expect(list).toHaveLength(2);
	});
});
