import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const plans = vi.hoisted(() => ({ getPlanSettings: vi.fn() }));
vi.mock('$lib/server/plans', () => plans);

async function load(key: string | undefined = 're_test') {
	vi.resetModules();
	vi.doMock('$env/static/private', () => ({ RESEND_API_KEY: key }));
	vi.doMock('$lib/server/plans', () => plans);
	return import('./email');
}

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
	fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => '' });
	vi.stubGlobal('fetch', fetchMock);
	plans.getPlanSettings.mockReset().mockResolvedValue({
		free: { cutsPerDay: 3 }, lite: { cutsPerMonth: 100 }, pro: { cutsPerMonth: null },
	});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.unstubAllGlobals());

const sent = () => {
	const [url, init] = fetchMock.mock.calls.at(-1)!;
	const body = JSON.parse(init.body);
	return { url, init, ...body } as { url: string; init: RequestInit; from: string; to: string | string[]; subject: string; html: string };
};
const XSS = '<script>alert(1)</script>';
const D = new Date('2027-03-15T12:00:00Z');

describe('utilities', () => {
	it('formats money and dates', async () => {
		const m = await load();
		expect(m.fmtAmount(29, 'usd')).toBe('$29.00');
		expect(m.fmtAmount(1234.5, 'USD')).toBe('$1,234.50');
		expect(m.fmtDate(D)).toBe('March 15, 2027');
	});
	it('takes a first name with a friendly fallback', async () => {
		const m = await load();
		expect(m.firstName('Sam Rivera')).toBe('Sam');
		expect(m.firstName('')).toBe('there');
		expect(m.firstName('   ')).toBe('there');
		expect(m.firstName(undefined as never)).toBe('there');
	});
	it('escapes HTML', async () => {
		const m = await load();
		expect(m.escapeHtml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
	});
});

describe('sendEmail', () => {
	it('posts to Resend with the key, sender, recipient, subject and html', async () => {
		const m = await load('re_secret');
		await m.sendEmail('a@x.com', 'Hello', '<p>hi</p>');
		const s = sent();
		expect(s.url).toBe('https://api.resend.com/emails');
		expect((s.init.headers as Record<string, string>).Authorization).toBe('Bearer re_secret');
		expect(s).toMatchObject({ from: 'OmniPlot <noreply@omniplot.app>', to: 'a@x.com', subject: 'Hello', html: '<p>hi</p>' });
	});
	it('skips quietly when no key is configured', async () => {
		const m = await load('');
		await m.sendEmail('a@x.com', 'Hello', 'x');
		expect(fetchMock).not.toHaveBeenCalled();
	});
	it('throws with the status and body on failure, so callers can retry', async () => {
		fetchMock.mockResolvedValue({ ok: false, status: 422, text: async () => 'bad address' });
		const m = await load();
		await expect(m.sendEmail('a@x.com', 's', 'h')).rejects.toThrow('Resend error 422: bad address');
		fetchMock.mockResolvedValue({ ok: false, status: 500, text: async () => { throw new Error('x'); } });
		await expect(m.sendEmail('a@x.com', 's', 'h')).rejects.toThrow('Resend error 500');
	});
});

describe('financial notices', () => {
	it('purchase confirmation', async () => {
		const m = await load();
		await m.sendUpgradeEmail('a@x.com', 'Sam', 'Pro', 29, 'usd', D);
		expect(sent().subject).toBe("You're on Pro — let's get cutting");
		expect(sent().html).toContain('$29.00');
		expect(sent().html).toContain('March 15, 2027');
	});
	it('receipt: amount, plan, period and optional PDF link', async () => {
		const m = await load();
		await m.sendReceiptEmail('a@x.com', 'Sam', 29, 'usd', 'Pro plan', 'https://pdf.test/in_1', D);
		expect(sent().subject).toBe('Receipt from OmniPlot — $29.00');
		expect(sent().html).toContain('https://pdf.test/in_1');
		await m.sendReceiptEmail('a@x.com', 'Sam', 29, 'usd', 'Pro plan', null, D);
		expect(sent().html).not.toContain('Download invoice PDF');
	});
	it('cancellation scheduled: addresses the person, shows access-until, no further charge', async () => {
		const m = await load();
		await m.sendCancellationEmail('a@x.com', 'Sam Rivera', 'Pro', D);
		const s = sent();
		expect(s.subject).toBe('Your OmniPlot cancellation is scheduled');
		expect(s.html).toContain('Sam, your');
		expect(s.html).toContain('March 15, 2027');
		expect(s.html).toContain("won't be charged again");
		expect(s.html).toContain('Keep My Plan');
	});
	it('never says "there, your" for a nameless user', async () => {
		const m = await load();
		await m.sendCancellationEmail('a@x.com', '', 'Pro', D);
		expect(sent().html).not.toContain('there, your');
		expect(sent().html).toContain('Your Pro access continues');
	});
	it('reactivated: shows next renewal only when known', async () => {
		const m = await load();
		await m.sendReactivatedEmail('a@x.com', 'Sam', 'Pro', D);
		expect(sent().html).toContain('Next renewal');
		await m.sendReactivatedEmail('a@x.com', 'Sam', 'Pro', null);
		expect(sent().html).not.toContain('Next renewal');
		expect(sent().subject).toBe('Your OmniPlot plan will keep renewing');
	});
	it('plan ended: says no further charges and offers to resubscribe', async () => {
		const m = await load();
		await m.sendPlanEndedEmail('a@x.com', 'Sam', 'Pro', D);
		expect(sent().subject).toBe('Your OmniPlot subscription has ended');
		expect(sent().html).toContain('Resubscribe');
		expect(sent().html).toContain("won't be charged again");
	});
	it('upcoming charge: amount, date, card', async () => {
		const m = await load();
		await m.sendUpcomingRenewalEmail('a@x.com', 'Sam', 'Pro', 29, 'usd', D, 'Visa ending 4242');
		expect(sent().subject).toBe('Upcoming OmniPlot charge — $29.00 on March 15, 2027');
		expect(sent().html).toContain('Visa ending 4242');
		await m.sendUpcomingRenewalEmail('a@x.com', 'Sam', 'Pro', 29, 'usd', D, null);
		expect(sent().html).not.toContain('Visa');
	});
	it('payment failed: shows the retry date when there is one', async () => {
		const m = await load();
		await m.sendPaymentFailedEmail('a@x.com', 'Sam', 'Pro', 29, 'usd', D, 'Visa ending 4242');
		expect(sent().subject).toBe('Action needed: your OmniPlot payment failed');
		expect(sent().html).toContain('March 15, 2027');
		await m.sendPaymentFailedEmail('a@x.com', 'Sam', 'Pro', 29, 'usd', null, null);
		expect(sent().html).not.toContain('March 15, 2027');
	});
	it('payment action required: links to the hosted invoice when given', async () => {
		const m = await load();
		await m.sendPaymentActionRequiredEmail('a@x.com', 'Sam', 'Pro', 29, 'usd', 'https://pay.test/i');
		expect(sent().html).toContain('https://pay.test/i');
		expect(sent().subject).toBe('Action needed: confirm your OmniPlot payment');
		await m.sendPaymentActionRequiredEmail('a@x.com', 'Sam', 'Pro', 29, 'usd', null);
		expect(sent().html).not.toContain('https://pay.test/i');
	});
	it('trial ending: promises a charge only when one will happen', async () => {
		const m = await load();
		await m.sendTrialEndingEmail('a@x.com', 'Sam', 'Pro', D, 29, 'usd');
		const withCharge = sent().html;
		await m.sendTrialEndingEmail('a@x.com', 'Sam', 'Pro', D, null, 'usd');
		expect(sent().subject).toBe('Your OmniPlot trial ends March 15, 2027');
		expect(withCharge).toContain('$29.00');
		expect(sent().html).not.toContain('$29.00');
	});
	it('refund', async () => {
		const m = await load();
		await m.sendRefundEmail('a@x.com', 'Sam', 10, 'usd');
		expect(sent().subject).toBe('Refund issued — $10.00');
		expect(sent().html).toContain('5–10 business days');
	});
	it('free-month credit', async () => {
		const m = await load();
		await m.sendAccountCreditEmail('a@x.com', 'Sam', '1 month on us', 1);
		expect(sent().subject).toBe('Next month is on us — OmniPlot');
		await m.sendAccountCreditEmail('a@x.com', 'Sam', '3 months on us', 3);
		expect(sent().subject).toBe('Your next 3 months are on us — OmniPlot');
		await m.sendAccountCreditEmail('a@x.com', 'Sam', '$5 off on us', null);
		expect(sent().subject).toBe('A discount on us — OmniPlot');
	});

	it.each([
		['upgrade', (m: any) => m.sendUpgradeEmail('a@x.com', 'Sam', XSS, 29, 'usd', D)],
		['receipt', (m: any) => m.sendReceiptEmail('a@x.com', 'Sam', 29, 'usd', XSS, null, D)],
		['cancellation', (m: any) => m.sendCancellationEmail('a@x.com', XSS, XSS, D)],
		['reactivated', (m: any) => m.sendReactivatedEmail('a@x.com', XSS, XSS, D)],
		['plan ended', (m: any) => m.sendPlanEndedEmail('a@x.com', XSS, XSS, D)],
		['upcoming', (m: any) => m.sendUpcomingRenewalEmail('a@x.com', XSS, XSS, 29, 'usd', D, XSS)],
		['payment failed', (m: any) => m.sendPaymentFailedEmail('a@x.com', XSS, XSS, 29, 'usd', D, XSS)],
		['action required', (m: any) => m.sendPaymentActionRequiredEmail('a@x.com', XSS, XSS, 29, 'usd', null)],
		['trial ending', (m: any) => m.sendTrialEndingEmail('a@x.com', XSS, XSS, D, 29, 'usd')],
	])('%s email never lets a plan or name inject HTML', async (_n, fn) => {
		const m = await load();
		await fn(m);
		expect(sent().html).not.toContain('<script>');
	});
});

describe('other emails', () => {
	it('welcome', async () => {
		const m = await load();
		await m.sendWelcomeEmail('a@x.com', 'Sam Rivera');
		expect(sent().subject).toBe('Welcome to OmniPlot');
		expect(sent().html).toContain('Welcome to OmniPlot, Sam');
	});
	it('monthly report uses the admin-set allowance for the tier', async () => {
		const m = await load();
		await m.sendMonthlyReportEmail('a@x.com', 'Sam', 'March', 42, 7, 'lite');
		expect(sent().subject).toBe('Your March usage report — OmniPlot');
		expect(sent().html).toContain('42');
		await m.sendMonthlyReportEmail('a@x.com', 'Sam', 'March', 1, 1, 'admin');
		expect(sent().html).toContain('unlimited cuts');
	});
	const ticket = { ref: 'T-1', subject: 'Cannot cut', name: 'Sam', email: 'sam@x.com', topicLabel: 'Cutting', link: 'https://omniplot.app/support/t1' };
	it('support ticket emails go to the requester and escape ticket text', async () => {
		const m = await load();
		await m.sendTicketReceivedEmail({ ...ticket, subject: XSS }, [{ title: 'Try this', body: 'Do x', href: 'https://h' }]);
		expect(sent().to).toBe('sam@x.com');
		expect(sent().html).not.toContain('<script>');
		await m.sendTicketReplyEmail(ticket, XSS, 'open');
		expect(sent().html).not.toContain('<script>');
		await m.sendTicketStatusEmail(ticket, 'resolved');
		await m.sendTicketStatusEmail(ticket, 'closed', true);
		await m.sendTicketDuplicateEmail(ticket, { ref: 'T-0', subject: 'Orig', link: 'https://l' });
		await m.sendTicketNudgeEmail(ticket);
		expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(6);
	});
	it('admin ticket and digest emails go to staff', async () => {
		const m = await load();
		await m.sendAdminTicketEmail({ ...ticket, priority: 'high', tags: ['billing'], tier: 'pro' }, 'new', 'Help', 'https://admin');
		expect(sent().to).toMatch(/@omniplot\.app$/);
		await m.sendAdminTicketEmail({ ...ticket, priority: 'low', tags: [], tier: null }, 'reopened', 'Again', 'https://admin');
		await m.sendAdminDigestEmail([{ ref: 'T-1', subject: 'S', name: 'Sam', priority: 'urgent', waitingHours: 30, link: 'https://l' }]);
		expect(sent().subject).toBe('[OmniPlot] 1 support ticket overdue');
	});
});
