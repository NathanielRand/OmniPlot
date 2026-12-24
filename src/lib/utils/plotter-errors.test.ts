import { describe, it, expect } from 'vitest';
import { classifyError } from './plotter-errors';

const code = (raw: string, conn: any, status?: number) => classifyError(raw, conn, status).code;

describe('classifyError: network plotters', () => {
	it.each([
		['connect ECONNREFUSED 10.0.0.5:9100', undefined, 'NET_REFUSED'],
		['bad gateway', 502, 'NET_REFUSED'],
		['connect ETIMEDOUT', undefined, 'NET_TIMEOUT'],
		['request timed out', undefined, 'NET_TIMEOUT'],
		['gateway timeout', 504, 'NET_TIMEOUT'],
		['getaddrinfo ENOTFOUND plotter.local', undefined, 'NET_NOT_FOUND'],
		['server exploded', 500, 'NET_HTTP'],
	])('%s (%s) → %s', (raw, status, expected) => expect(code(raw, 'network', status as number | undefined)).toBe(expected));
	it('falls through to UNKNOWN with no signal', () => expect(code('???', 'network')).toBe('UNKNOWN'));
});

describe('classifyError: cut agent', () => {
	it.each([
		['Failed to fetch', 'AGENT_OFFLINE'],
		['Agent not reachable', 'AGENT_OFFLINE'],
		['NetworkError when attempting', 'AGENT_OFFLINE'],
		['fetch error', 'AGENT_OFFLINE'],
		['port is busy', 'AGENT_PORT_BUSY'],
		['device in use', 'AGENT_PORT_BUSY'],
		['port COM3 not found', 'AGENT_PORT_MISSING'],
		['/dev/ttyUSB0: no such file', 'AGENT_PORT_MISSING'],
		['invalid command HPGL', 'AGENT_HPGL_REJECT'],
		['Parse error at 4', 'AGENT_HPGL_REJECT'],
	])('%s → %s', (raw, expected) => expect(code(raw, 'cut-agent')).toBe(expected));
	it('uses AGENT_ERROR for other HTTP failures', () => expect(code('weird', 'cut-agent', 500)).toBe('AGENT_ERROR'));
});

describe('classifyError: usb serial', () => {
	it.each([
		['Web Serial is not supported', 'SERIAL_BROWSER'],
		['Use Chrome or Edge', 'SERIAL_BROWSER'],
		['The user aborted a request', 'SERIAL_NO_PORT'],
		['Selection cancelled', 'SERIAL_NO_PORT'],
		['Permission denied', 'SERIAL_PERMISSION'],
		['Access is denied', 'SERIAL_PERMISSION'],
		['Port is busy', 'SERIAL_BUSY'],
		['file locked', 'SERIAL_BUSY'],
		['InvalidStateError', 'SERIAL_DISCONNECT'],
		['device disconnected', 'SERIAL_DISCONNECT'],
	])('%s → %s', (raw, expected) => expect(code(raw, 'usb-serial')).toBe(expected));
});

describe('classifyError: general', () => {
	it('detects Silhouette GPGL on any connection', () => {
		expect(code('GPGL needed', 'download')).toBe('PROTO_GPGL');
		expect(code('Silhouette Cameo', 'network')).toBe('PROTO_GPGL');
	});
	it('returns an escalating UNKNOWN that keeps the raw text', () => {
		const d = classifyError('mystery', 'download');
		expect(d).toMatchObject({ code: 'UNKNOWN', escalate: true, raw: 'mystery' });
		expect(d.steps.length).toBeGreaterThan(0);
	});
	it('every diagnostic has a title, message, steps and the raw error', () => {
		for (const [raw, conn] of [['ECONNREFUSED', 'network'], ['failed to fetch', 'cut-agent'], ['aborted', 'usb-serial']] as const) {
			const d = classifyError(raw, conn);
			expect(d.title && d.message).toBeTruthy();
			expect(d.steps.length).toBeGreaterThan(0);
			expect(d.raw).toBe(raw);
		}
	});
	it('only flags likely app bugs for escalation', () => {
		expect(classifyError('ECONNREFUSED', 'network').escalate).toBe(false);
		expect(classifyError('x', 'network', 500).escalate).toBe(true);
		expect(classifyError('hpgl error', 'cut-agent').escalate).toBe(true);
	});
});
