<svelte:head>
	<title>Tests — OmniPlot Admin</title>
</svelte:head>

<script lang="ts">
	import { onMount } from "svelte";
	import Badge from "$lib/components/ui/Badge.svelte";
	import { auth } from "$lib/firebase/client";
	import {
		coverageByArea,
		coverageTone,
		formatDuration,
		untestedFiles,
		weakestFiles,
		type TestReport,
	} from "$lib/admin/test-report";

	let report  = $state<TestReport | null>(null);
	let loading = $state(true);
	let error   = $state("");

	type Tab = "files" | "areas" | "untested" | "weakest";
	let tab    = $state<Tab>("areas");
	let search = $state("");
	let onlyFailed = $state(false);

	onMount(load);

	async function load() {
		loading = true;
		error = "";
		try {
			const token = await auth.currentUser?.getIdToken();
			const res = await fetch("/api/admin/tests", { headers: token ? { Authorization: `Bearer ${token}` } : {} });
			if (!res.ok) throw new Error(res.status === 403 ? "Admin access required." : `Request failed (${res.status}).`);
			report = await res.json();
		} catch (e) {
			error = e instanceof Error ? e.message : "Failed to load the test report.";
		} finally {
			loading = false;
		}
	}

	const q = $derived(search.trim().toLowerCase());
	const match = (file: string) => !q || file.toLowerCase().includes(q);

	const areas    = $derived(report ? coverageByArea(report.coverageFiles).filter((a) => match(a.area)) : []);
	const untested = $derived(report ? untestedFiles(report.coverageFiles).filter((f) => match(f.file)) : []);
	const weakest  = $derived(report ? weakestFiles(report.coverageFiles, 200).filter((f) => match(f.file)) : []);
	const files    = $derived(
		report ? report.files.filter((f) => match(f.file) && (!onlyFailed || f.status === "failed")) : [],
	);
	const untestedCount = $derived(report ? untestedFiles(report.coverageFiles).length : 0);

	const fmtDate = (iso: string) =>
		new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });

	const TABS: { id: Tab; label: string }[] = [
		{ id: "areas",    label: "Coverage By Area" },
		{ id: "files",    label: "Test Files" },
		{ id: "untested", label: "Untested Files" },
		{ id: "weakest",  label: "Weakest Files" },
	];
</script>

<div class="page">
	<div class="page-header">
		<div>
			<h1 class="page-title">Tests</h1>
			<p class="page-sub">Latest test run and code coverage for the app.</p>
		</div>
		<button class="refresh-btn" onclick={load} disabled={loading}>{loading ? "Loading…" : "Refresh"}</button>
	</div>

	{#if error}
		<div class="notice notice--danger" role="alert">{error}</div>
	{:else if loading && !report}
		<div class="notice">Loading report…</div>
	{:else if report}
		<div class="run-meta">
			<Badge variant={report.success ? "success" : "danger"} dot size="sm">{report.success ? "All passing" : "Failures"}</Badge>
			<span>Run {fmtDate(report.generatedAt)}</span>
			{#if report.commit}<span>· <code>{report.commit}</code>{report.branch ? ` on ${report.branch}` : ""}</span>{/if}
			<span>· took {formatDuration(report.durationMs)}</span>
		</div>

		<div class="stats-row">
			<div class="stat-card">
				<span class="stat-label">Tests</span>
				<span class="stat-value">{report.totals.passed}<span class="stat-of"> / {report.totals.tests}</span></span>
				<span class="stat-sub">{report.totals.files} files{report.totals.skipped ? `, ${report.totals.skipped} skipped` : ""}</span>
			</div>
			<div class="stat-card" class:stat-card--danger={report.totals.failed > 0}>
				<span class="stat-label">Failing</span>
				<span class="stat-value">{report.totals.failed}</span>
				<span class="stat-sub">{report.totals.failed ? "Needs attention" : "None"}</span>
			</div>
			<div class="stat-card stat-card--{coverageTone(report.coverage.lines)}">
				<span class="stat-label">Line Coverage</span>
				<span class="stat-value">{report.coverage.lines}%</span>
				<span class="stat-sub">{report.coverage.coveredLines.toLocaleString()} of {report.coverage.lineCount.toLocaleString()} lines</span>
			</div>
			<div class="stat-card stat-card--{coverageTone(report.coverage.branches)}">
				<span class="stat-label">Branch Coverage</span>
				<span class="stat-value">{report.coverage.branches}%</span>
				<span class="stat-sub">Decisions both ways</span>
			</div>
			<div class="stat-card stat-card--{coverageTone(report.coverage.functions)}">
				<span class="stat-label">Function Coverage</span>
				<span class="stat-value">{report.coverage.functions}%</span>
				<span class="stat-sub">Functions called</span>
			</div>
			<div class="stat-card" class:stat-card--warn={untestedCount > 0}>
				<span class="stat-label">Untested Files</span>
				<span class="stat-value">{untestedCount}</span>
				<span class="stat-sub">of {report.coverageFiles.length} source files</span>
			</div>
		</div>

		<div class="toolbar">
			<div class="tabs" role="tablist">
				{#each TABS as t}
					<button class="tab" class:tab--active={tab === t.id} role="tab" aria-selected={tab === t.id} onclick={() => (tab = t.id)}>{t.label}</button>
				{/each}
			</div>
			<input class="search" type="search" placeholder="Filter by path…" bind:value={search} aria-label="Filter by path" />
			{#if tab === "files"}
				<label class="check"><input type="checkbox" bind:checked={onlyFailed} /> Failing only</label>
			{/if}
		</div>

		<div class="table-wrap">
			{#if tab === "areas"}
				<table class="table">
					<thead><tr><th>Area</th><th class="num">Files</th><th class="num">Untested</th><th class="num">Lines</th><th>Coverage</th></tr></thead>
					<tbody>
						{#each areas as a (a.area)}
							<tr>
								<td><code>{a.area}</code></td>
								<td class="num">{a.files}</td>
								<td class="num">{a.untested || "—"}</td>
								<td class="num">{a.coveredLines.toLocaleString()} / {a.lineCount.toLocaleString()}</td>
								<td><div class="bar" title="{a.lines}%"><div class="bar-fill bar-fill--{coverageTone(a.lines)}" style="width:{a.lines}%"></div><span>{a.lines}%</span></div></td>
							</tr>
						{:else}
							<tr><td colspan="5" class="empty">Nothing matches.</td></tr>
						{/each}
					</tbody>
				</table>
			{:else if tab === "files"}
				<table class="table">
					<thead><tr><th>Test file</th><th>Status</th><th class="num">Tests</th><th class="num">Duration</th></tr></thead>
					<tbody>
						{#each files as f (f.file)}
							<tr>
								<td>
									<code>{f.file}</code>
									{#each f.failures as fail}
										<div class="failure"><strong>{fail.name}</strong><br />{fail.message}</div>
									{/each}
								</td>
								<td><Badge variant={f.status === "passed" ? "success" : "danger"} size="sm">{f.status === "passed" ? "Passed" : "Failed"}</Badge></td>
								<td class="num">{f.passed}{f.failed ? ` (+${f.failed} failing)` : ""}</td>
								<td class="num">{formatDuration(f.durationMs)}</td>
							</tr>
						{:else}
							<tr><td colspan="4" class="empty">No test files match.</td></tr>
						{/each}
					</tbody>
				</table>
			{:else}
				{@const rows = tab === "untested" ? untested : weakest}
				<table class="table">
					<thead><tr><th>Source file</th><th class="num">Lines</th><th class="num">Branches</th><th class="num">Functions</th><th>Coverage</th></tr></thead>
					<tbody>
						{#each rows as f (f.file)}
							<tr>
								<td><code>{f.file}</code></td>
								<td class="num">{f.coveredLines} / {f.lineCount}</td>
								<td class="num">{f.branches}%</td>
								<td class="num">{f.functions}%</td>
								<td><div class="bar"><div class="bar-fill bar-fill--{coverageTone(f.lines)}" style="width:{f.lines}%"></div><span>{f.lines}%</span></div></td>
							</tr>
						{:else}
							<tr><td colspan="5" class="empty">{tab === "untested" ? "Every source file has at least some coverage." : "Nothing matches."}</td></tr>
						{/each}
					</tbody>
				</table>
			{/if}
		</div>

		<p class="hint">
			This report is generated by running <code>pnpm test:report</code> in the repo. It reflects the commit shown above,
			not a live run. Commit the updated report to refresh this page.
		</p>
	{/if}
</div>

<style>
	.page { padding: 32px; max-width: 1400px; margin: 0 auto; display: flex; flex-direction: column; gap: 20px; }
	.page-header { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 16px; }
	.page-title { font-family: var(--font-display); font-size: 1.5rem; font-weight: 800; color: var(--text-primary); margin: 0 0 4px; letter-spacing: -0.02em; }
	.page-sub { font-size: 0.875rem; color: var(--text-secondary); margin: 0; }
	.refresh-btn {
		padding: 8px 14px; font-size: 0.8125rem; font-weight: 600; color: var(--text-secondary);
		background: var(--bg-surface); border: 1px solid var(--border-default); border-radius: var(--radius-md); cursor: pointer;
	}
	.refresh-btn:disabled { opacity: 0.6; cursor: default; }
	.notice { padding: 14px 16px; border-radius: var(--radius-md); background: var(--bg-surface); border: 1px solid var(--border-default); color: var(--text-secondary); font-size: 0.875rem; }
	.notice--danger { color: var(--color-danger); border-color: color-mix(in srgb, var(--color-danger) 40%, var(--border-default)); }
	.run-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 0.8125rem; color: var(--text-secondary); }
	.stats-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; }
	.stat-card { display: flex; flex-direction: column; gap: 2px; padding: 14px 16px; background: var(--bg-surface); border: 1px solid var(--border-default); border-radius: var(--radius-md); }
	.stat-card--good  { border-color: color-mix(in srgb, var(--color-success) 45%, var(--border-default)); }
	.stat-card--ok, .stat-card--warn { border-color: color-mix(in srgb, var(--color-warning) 45%, var(--border-default)); }
	.stat-card--bad, .stat-card--danger { border-color: color-mix(in srgb, var(--color-danger) 45%, var(--border-default)); }
	.stat-label { font-size: 0.75rem; color: var(--text-tertiary); }
	.stat-value { font-family: var(--font-display); font-size: 1.5rem; font-weight: 800; color: var(--text-primary); }
	.stat-of { font-size: 0.875rem; font-weight: 600; color: var(--text-tertiary); }
	.stat-sub { font-size: 0.75rem; color: var(--text-secondary); }
	.toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
	.tabs { display: flex; gap: 4px; }
	.tab { padding: 7px 12px; font-size: 0.8125rem; font-weight: 600; color: var(--text-secondary); background: none; border: 1px solid transparent; border-radius: var(--radius-md); cursor: pointer; }
	.tab:hover { background: var(--interactive-hover); color: var(--text-primary); }
	.tab--active { background: var(--bg-surface-3); color: var(--text-primary); }
	.search { margin-left: auto; min-width: 220px; padding: 7px 12px; font-size: 0.8125rem; color: var(--text-primary); background: var(--bg-surface); border: 1px solid var(--border-default); border-radius: var(--radius-md); }
	.check { display: inline-flex; align-items: center; gap: 6px; font-size: 0.8125rem; color: var(--text-secondary); }
	.table-wrap { overflow-x: auto; background: var(--bg-surface); border: 1px solid var(--border-default); border-radius: var(--radius-md); }
	.table { width: 100%; border-collapse: collapse; font-size: 0.8125rem; }
	.table th { text-align: left; padding: 10px 14px; font-weight: 600; color: var(--text-tertiary); border-bottom: 1px solid var(--border-default); white-space: nowrap; }
	.table td { padding: 9px 14px; color: var(--text-primary); border-bottom: 1px solid var(--border-subtle, var(--border-default)); vertical-align: top; }
	.table tr:last-child td { border-bottom: none; }
	.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
	code { font-family: var(--font-mono, monospace); font-size: 0.78rem; }
	.empty { text-align: center; color: var(--text-tertiary); padding: 24px; }
	.bar { position: relative; display: flex; align-items: center; min-width: 140px; height: 18px; background: var(--bg-surface-3); border-radius: 9px; overflow: hidden; }
	.bar-fill { position: absolute; inset: 0 auto 0 0; border-radius: 9px; }
	.bar-fill--good { background: color-mix(in srgb, var(--color-success) 55%, transparent); }
	.bar-fill--ok   { background: color-mix(in srgb, var(--color-warning) 55%, transparent); }
	.bar-fill--bad  { background: color-mix(in srgb, var(--color-danger) 55%, transparent); }
	.bar span { position: relative; padding-left: 8px; font-size: 0.72rem; font-weight: 600; font-variant-numeric: tabular-nums; }
	.failure { margin-top: 6px; padding: 8px 10px; font-size: 0.75rem; color: var(--color-danger); background: color-mix(in srgb, var(--color-danger) 8%, transparent); border-radius: var(--radius-sm); white-space: pre-wrap; }
	.hint { font-size: 0.78rem; color: var(--text-tertiary); margin: 0; }
</style>
