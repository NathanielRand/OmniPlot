import { describe, it, expect } from 'vitest';
import {
	areaOf, coverageByArea, coverageTone, formatDuration, untestedFiles, weakestFiles, type CoverageFile,
} from './test-report';
import { buildReport } from '../../../scripts/test-report.mjs';

const cf = (file: string, lineCount: number, coveredLines: number): CoverageFile => ({
	file, lineCount, coveredLines, lines: lineCount ? Math.round((coveredLines / lineCount) * 100) : 100,
	branches: 0, functions: 0, statements: 0,
});

describe('areaOf', () => {
	it('groups API routes by their first folder', () => {
		expect(areaOf('src/routes/api/billing/cancel/+server.ts')).toBe('src/routes/api/billing');
		expect(areaOf('src/routes/api/version/+server.ts')).toBe('src/routes/api/version');
	});
	it('groups pages by route group', () => {
		expect(areaOf('src/routes/admin/users/+page.svelte')).toBe('src/routes/admin');
		expect(areaOf('src/routes/(app)/settings/+page.svelte')).toBe('src/routes/(app)');
	});
	it('groups lib folders and keeps lib root files separate', () => {
		expect(areaOf('src/lib/server/email.ts')).toBe('src/lib/server');
		expect(areaOf('src/lib/plans.ts')).toBe('src/lib');
	});
});

describe('coverage helpers', () => {
	const files = [cf('src/lib/server/a.ts', 100, 0), cf('src/lib/server/b.ts', 100, 50), cf('src/lib/utils/c.ts', 10, 10), cf('src/lib/types/d.ts', 0, 0)];

	it('aggregates by area, largest first, counting untested files', () => {
		const areas = coverageByArea(files);
		expect(areas[0]).toMatchObject({ area: 'src/lib/server', files: 2, untested: 1, lineCount: 200, coveredLines: 50, lines: 25 });
		expect(areas.find((a) => a.area === 'src/lib/types')?.lines).toBe(100);
	});
	it('lists only files with code and zero coverage as untested', () => {
		expect(untestedFiles(files).map((f) => f.file)).toEqual(['src/lib/server/a.ts']);
	});
	it('ranks partially covered files by uncovered line count', () => {
		expect(weakestFiles(files).map((f) => f.file)).toEqual(['src/lib/server/b.ts']);
		expect(weakestFiles([cf('x', 100, 1), cf('y', 10, 1)], 1).map((f) => f.file)).toEqual(['x']);
	});
	it('picks a tone from the percentage', () => {
		expect([coverageTone(95), coverageTone(80), coverageTone(60), coverageTone(10)]).toEqual(['good', 'good', 'ok', 'bad']);
	});
	it('formats durations', () => {
		expect(formatDuration(250)).toBe('250 ms');
		expect(formatDuration(2500)).toBe('2.5 s');
		expect(formatDuration(125000)).toBe('2 m 5 s');
	});
});

describe('buildReport', () => {
	const vitest = {
		success: false, numTotalTests: 3, numPassedTests: 2, numFailedTests: 1, numPendingTests: 0,
		testResults: [
			{ name: 'C:\\repo\\src\\b.test.ts', status: 'failed', startTime: 0, endTime: 40, assertionResults: [
				{ status: 'passed', fullName: 'b ok' },
				{ status: 'failed', fullName: 'b breaks', failureMessages: ['AssertionError: nope\n  at x'] },
			] },
			{ name: 'C:\\repo\\src\\a.test.ts', status: 'passed', startTime: 10, endTime: 30, assertionResults: [{ status: 'passed', fullName: 'a ok' }] },
		],
	};
	const summary = {
		total: { lines: { pct: 50, total: 20, covered: 10 }, statements: { pct: 40 }, branches: { pct: 30 }, functions: { pct: 20 } },
		'C:\\repo\\src\\lib\\x.ts': { lines: { pct: 50, total: 20, covered: 10 }, branches: { pct: 30 }, functions: { pct: 20 }, statements: { pct: 40 } },
	};
	const report = buildReport(vitest, summary, { root: 'C:\\repo', commit: 'abc1234', branch: 'dev', generatedAt: '2026-01-01T00:00:00.000Z', durationMs: 900 });

	it('relativizes paths and sorts files', () => {
		expect(report.files.map((f: { file: string }) => f.file)).toEqual(['src/a.test.ts', 'src/b.test.ts']);
		expect(report.coverageFiles[0].file).toBe('src/lib/x.ts');
	});
	it('captures failures with a one-line message', () => {
		const b = report.files[1];
		expect(b).toMatchObject({ status: 'failed', passed: 1, failed: 1, durationMs: 40 });
		expect(b.failures).toEqual([{ name: 'b breaks', message: 'AssertionError: nope' }]);
	});
	it('rolls up totals, coverage and metadata', () => {
		expect(report.success).toBe(false);
		expect(report.totals).toEqual({ files: 2, tests: 3, passed: 2, failed: 1, skipped: 0 });
		expect(report.coverage).toMatchObject({ lines: 50, branches: 30, functions: 20, lineCount: 20, coveredLines: 10 });
		expect(report).toMatchObject({ commit: 'abc1234', branch: 'dev', durationMs: 900, generatedAt: '2026-01-01T00:00:00.000Z' });
	});
	it('reports success only when every file passed', () => {
		const ok = buildReport({ success: true, testResults: [vitest.testResults[1]] }, summary, { root: 'C:\\repo' });
		expect(ok.success).toBe(true);
		expect(ok.totals.tests).toBe(1);
	});
	it('tolerates empty input', () => {
		const empty = buildReport({}, undefined, {});
		expect(empty.files).toEqual([]);
		expect(empty.coverage.lines).toBe(0);
	});
});
