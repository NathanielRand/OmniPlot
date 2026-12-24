// Shapes + pure helpers for the Admin → Tests page. The report itself is written
// by scripts/test-report.mjs and served by /api/admin/tests.

export interface TestFileResult {
	file: string;
	status: 'passed' | 'failed';
	tests: number;
	passed: number;
	failed: number;
	skipped: number;
	durationMs: number;
	failures: { name: string; message: string }[];
}

export interface CoverageFile {
	file: string;
	lines: number;
	lineCount: number;
	coveredLines: number;
	branches: number;
	functions: number;
	statements: number;
}

export interface TestReport {
	generatedAt: string;
	commit: string | null;
	branch: string | null;
	durationMs: number;
	success: boolean;
	totals: { files: number; tests: number; passed: number; failed: number; skipped: number };
	coverage: { lines: number; statements: number; branches: number; functions: number; lineCount: number; coveredLines: number };
	files: TestFileResult[];
	coverageFiles: CoverageFile[];
}

export interface AreaCoverage {
	area: string;
	files: number;
	untested: number;
	lineCount: number;
	coveredLines: number;
	lines: number;
}

/** "src/routes/api/billing/cancel/+server.ts" → "src/routes/api/billing"; "src/lib/utils/x.ts" → "src/lib/utils". */
export function areaOf(file: string): string {
	const parts = file.split('/');
	if (parts[1] === 'routes') {
		if (parts[2] === 'api') return parts.slice(0, 4).join('/');
		return parts.slice(0, 3).join('/');
	}
	if (parts[1] === 'lib' && parts.length > 3) return parts.slice(0, 3).join('/');
	return parts.slice(0, Math.min(parts.length - 1, 2)).join('/') || file;
}

export function coverageByArea(files: CoverageFile[]): AreaCoverage[] {
	const map = new Map<string, AreaCoverage>();
	for (const f of files) {
		const area = areaOf(f.file);
		const a = map.get(area) ?? { area, files: 0, untested: 0, lineCount: 0, coveredLines: 0, lines: 0 };
		a.files++;
		if (f.lineCount > 0 && f.coveredLines === 0) a.untested++;
		a.lineCount += f.lineCount;
		a.coveredLines += f.coveredLines;
		map.set(area, a);
	}
	return [...map.values()]
		.map((a) => ({ ...a, lines: a.lineCount ? Math.round((a.coveredLines / a.lineCount) * 1000) / 10 : 100 }))
		.sort((a, b) => b.lineCount - a.lineCount);
}

/** Files with real code that no test touches, largest first — the best next targets. */
export function untestedFiles(files: CoverageFile[]): CoverageFile[] {
	return files.filter((f) => f.lineCount > 0 && f.coveredLines === 0).sort((a, b) => b.lineCount - a.lineCount);
}

/** Partially covered files ranked by how many lines are still uncovered. */
export function weakestFiles(files: CoverageFile[], limit = 25): CoverageFile[] {
	return files
		.filter((f) => f.coveredLines > 0 && f.coveredLines < f.lineCount)
		.sort((a, b) => (b.lineCount - b.coveredLines) - (a.lineCount - a.coveredLines))
		.slice(0, limit);
}

export type CoverageTone = 'good' | 'ok' | 'bad';
export const coverageTone = (pct: number): CoverageTone => (pct >= 80 ? 'good' : pct >= 50 ? 'ok' : 'bad');

export function formatDuration(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)} ms`;
	const s = ms / 1000;
	if (s < 60) return `${s.toFixed(1)} s`;
	return `${Math.floor(s / 60)} m ${Math.round(s % 60)} s`;
}
