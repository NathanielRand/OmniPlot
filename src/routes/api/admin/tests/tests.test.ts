import { describe, it, expect, vi, beforeEach } from 'vitest';

const requireAdmin = vi.hoisted(() => vi.fn());
vi.mock('$lib/server/user-patterns', () => ({ requireAdmin }));
vi.mock('$lib/server/test-report.json', () => ({ default: { success: true, totals: { tests: 1 } } }));

import { GET } from './+server';

const call = () => GET({ request: new Request('http://x/api/admin/tests', { headers: { authorization: 'Bearer t' } }) } as never);

describe('GET /api/admin/tests', () => {
	beforeEach(() => requireAdmin.mockReset());

	it('rejects non-admins', async () => {
		requireAdmin.mockResolvedValue(null);
		const res = await call();
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: 'Forbidden' });
	});

	it('returns the report to admins and forwards the auth header', async () => {
		requireAdmin.mockResolvedValue({ uid: 'a', name: 'Admin' });
		const res = await call();
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ success: true });
		expect(requireAdmin).toHaveBeenCalledWith('Bearer t');
	});
});
