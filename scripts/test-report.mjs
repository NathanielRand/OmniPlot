// @ts-nocheck
// Runs the whole test suite with coverage and writes one merged report that the
// Admin → Tests page serves (src/lib/server/test-report.json).
//
//   pnpm test:report
//
// The app can't run tests itself on a hosted server, so this runs where the code
// is checked out (your machine or CI) and the report is committed with the code.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const toPosix = (p) => p.replace(/\\/g, '/');
const pct = (n) => (typeof n === 'number' ? Math.round(n * 100) / 100 : 0);

/**
 * Pure: merge a vitest JSON-reporter result and a coverage-summary.json into the
 * report shape the admin page reads. `root` is the repo root (absolute paths in
 * both inputs are made relative to it).
 */
/**
 * @param {any} vitestJson
 * @param {any} coverageSummary
 * @param {any} [meta]
 * @returns {any}
 */
export function buildReport(vitestJson, coverageSummary, meta = {}) {
	const root = toPosix(meta.root ?? '').replace(/\/?$/, '/');
	const rel = (p) => toPosix(p).replace(root, '');

	const files = (vitestJson.testResults ?? []).map((f) => {
		const tests = f.assertionResults ?? [];
		const failed = tests.filter((t) => t.status === 'failed');
		return {
			file: rel(f.name),
			status: f.status === 'passed' && !failed.length ? 'passed' : 'failed',
			tests: tests.length,
			passed: tests.filter((t) => t.status === 'passed').length,
			failed: failed.length,
			skipped: tests.filter((t) => t.status === 'pending' || t.status === 'skipped' || t.status === 'todo').length,
			durationMs: Math.round((f.endTime ?? 0) - (f.startTime ?? 0)),
			failures: failed.map((t) => ({
				name: t.fullName ?? t.title,
				message: String((t.failureMessages ?? [])[0] ?? '').split('\n')[0].slice(0, 300),
			})),
		};
	}).sort((a, b) => a.file.localeCompare(b.file));

	const total = coverageSummary?.total ?? {};
	const coverageFiles = Object.entries(coverageSummary ?? {})
		.filter(([k]) => k !== 'total')
		.map(([k, v]) => ({
			file: rel(k),
			lines: pct(v.lines?.pct),
			lineCount: v.lines?.total ?? 0,
			coveredLines: v.lines?.covered ?? 0,
			branches: pct(v.branches?.pct),
			functions: pct(v.functions?.pct),
			statements: pct(v.statements?.pct),
		}))
		.sort((a, b) => a.file.localeCompare(b.file));

	return {
		generatedAt: meta.generatedAt ?? new Date().toISOString(),
		commit: meta.commit ?? null,
		branch: meta.branch ?? null,
		durationMs: meta.durationMs ?? 0,
		success: !!vitestJson.success && files.every((f) => f.status === 'passed'),
		totals: {
			files: files.length,
			tests: vitestJson.numTotalTests ?? files.reduce((n, f) => n + f.tests, 0),
			passed: vitestJson.numPassedTests ?? files.reduce((n, f) => n + f.passed, 0),
			failed: vitestJson.numFailedTests ?? files.reduce((n, f) => n + f.failed, 0),
			skipped: vitestJson.numPendingTests ?? files.reduce((n, f) => n + f.skipped, 0),
		},
		coverage: {
			lines: pct(total.lines?.pct),
			statements: pct(total.statements?.pct),
			branches: pct(total.branches?.pct),
			functions: pct(total.functions?.pct),
			lineCount: total.lines?.total ?? 0,
			coveredLines: total.lines?.covered ?? 0,
		},
		files,
		coverageFiles,
	};
}

function git(args) {
	const r = spawnSync('git', args, { encoding: 'utf8' });
	return r.status === 0 ? r.stdout.trim() : null;
}

function main() {
	const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
	const tmp = mkdtempSync(join(tmpdir(), 'omniplot-tests-'));
	const jsonOut = join(tmp, 'vitest.json');
	const started = Date.now();

	const run = spawnSync(
		'npx',
		['vitest', 'run', '--coverage', '--reporter=default', '--reporter=json', `--outputFile.json=${jsonOut}`],
		{ cwd: root, stdio: 'inherit', shell: true },
	);

	try {
		const vitestJson = JSON.parse(readFileSync(jsonOut, 'utf8'));
		const coverageSummary = JSON.parse(readFileSync(join(root, 'coverage', 'coverage-summary.json'), 'utf8'));
		const report = buildReport(vitestJson, coverageSummary, {
			root,
			commit: git(['rev-parse', '--short', 'HEAD']),
			branch: git(['rev-parse', '--abbrev-ref', 'HEAD']),
			durationMs: Date.now() - started,
		});
		const out = join(root, 'src', 'lib', 'server', 'test-report.json');
		writeFileSync(out, JSON.stringify(report, null, '\t') + '\n');
		console.log(`\nWrote ${toPosix(relative(root, out))}: ${report.totals.passed}/${report.totals.tests} tests, ${report.coverage.lines}% line coverage over ${report.coverageFiles.length} files`);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
	process.exit(run.status ?? 1);
}

if (process.argv[1] && toPosix(process.argv[1]).endsWith('scripts/test-report.mjs')) main();
