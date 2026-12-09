/**
 * Eval aggregation: fold run records into quality metrics — PR open rate,
 * failure mix, spend. Statistics exclude `infra_error` runs (worker plumbing
 * failures say nothing about fix quality); a share of `other` failures above
 * 10% means the failure taxonomy is missing a category.
 */

import { type FailureCategory, normalizeRunRecord, type RunRecord } from "./runs.ts";

export interface ModelStats {
	/** `provider/model-id`, or "(settings default)" when the run had no explicit model. */
	model: string;
	runs: number;
	opened: number;
	/** opened / runs, in [0, 1]. */
	openRate: number;
}

export interface EvalReport {
	/** All records fed in, including infra_error. */
	totalRecords: number;
	/** Records analyzed: everything except infra_error. */
	analyzed: number;
	opened: number;
	/** opened / analyzed, in [0, 1]; 0 when nothing was analyzed. */
	openRate: number;
	budgetExceeded: number;
	/** Failure category → count, across analyzed non-opened runs. */
	failureMix: Partial<Record<FailureCategory, number>>;
	/** `other` failures / analyzed, in [0, 1]; above 0.1 flags a taxonomy gap. */
	otherShare: number;
	totalCostUsd: number;
	/** totalCostUsd / analyzed; 0 when nothing was analyzed. */
	avgCostUsd: number;
	/** Token totals across analyzed runs; unpriced models still report tokens. */
	tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
	/** Per-model breakdown, sorted by run count descending. */
	models: ModelStats[];
}

/** Parse a `YYYY-MM-DD` lower bound in local time; undefined means invalid. */
export function parseSinceDate(value: string): number | undefined {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (!match) return undefined;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const date = new Date(year, month - 1, day);
	if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return undefined;
	return date.getTime();
}

/**
 * Apply the eval command's filters. `since` is epoch ms from `parseSinceDate`.
 * Replay records are excluded by default: a dry run would double-count the
 * same issue and bias rates when comparing prompt or model changes.
 */
export function filterRunRecords(
	records: RunRecord[],
	filters: { repo?: string; model?: string; since?: number; includeReplay?: boolean },
): RunRecord[] {
	return records.filter(
		(record) =>
			(filters.includeReplay || !record.replayOf) &&
			(!filters.repo || record.repo === filters.repo) &&
			(!filters.model || record.model === filters.model) &&
			(filters.since === undefined || record.phases.startedAt >= filters.since),
	);
}

export function summarizeRuns(records: RunRecord[]): EvalReport {
	const normalized = records.map(normalizeRunRecord);
	const analyzedRecords = normalized.filter((record) => record.failureCategory !== "infra_error");
	const opened = analyzedRecords.filter((record) => record.status === "pr_opened").length;
	const analyzed = analyzedRecords.length;

	const failureMix: Partial<Record<FailureCategory, number>> = {};
	for (const record of analyzedRecords) {
		if (record.status === "pr_opened") continue;
		const category = record.failureCategory ?? "other";
		failureMix[category] = (failureMix[category] ?? 0) + 1;
	}

	const totalCostUsd = analyzedRecords.reduce((sum, record) => sum + record.costUsd, 0);
	const tokens = analyzedRecords.reduce(
		(sum, record) => ({
			input: sum.input + (record.tokens?.input ?? 0),
			output: sum.output + (record.tokens?.output ?? 0),
			cacheRead: sum.cacheRead + (record.tokens?.cacheRead ?? 0),
			cacheWrite: sum.cacheWrite + (record.tokens?.cacheWrite ?? 0),
		}),
		{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	);
	const byModel = new Map<string, { runs: number; opened: number }>();
	for (const record of analyzedRecords) {
		const model = record.model ?? "(settings default)";
		const stats = byModel.get(model) ?? { runs: 0, opened: 0 };
		stats.runs++;
		if (record.status === "pr_opened") stats.opened++;
		byModel.set(model, stats);
	}

	return {
		totalRecords: records.length,
		analyzed,
		opened,
		openRate: analyzed > 0 ? opened / analyzed : 0,
		budgetExceeded: analyzedRecords.filter((record) => record.status === "budget_exceeded").length,
		failureMix,
		otherShare: analyzed > 0 ? (failureMix.other ?? 0) / analyzed : 0,
		totalCostUsd,
		avgCostUsd: analyzed > 0 ? totalCostUsd / analyzed : 0,
		tokens,
		models: [...byModel.entries()]
			.map(([model, stats]) => ({ model, runs: stats.runs, opened: stats.opened, openRate: stats.opened / stats.runs }))
			.sort((a, b) => b.runs - a.runs),
	};
}

function percent(value: number): string {
	return `${Math.round(value * 100)}%`;
}

/** Render the report as the text block the eval command prints to stdout. */
export function renderReport(report: EvalReport): string {
	const lines: string[] = [];
	const excluded = report.totalRecords - report.analyzed;
	lines.push(`Eval report — ${report.totalRecords} run(s)${excluded > 0 ? ` (${excluded} infra_error excluded)` : ""}`);
	lines.push(`PR open rate: ${percent(report.openRate)} (${report.opened}/${report.analyzed} analyzed)`);
	lines.push(`Budget-exceeded runs: ${report.budgetExceeded}`);
	const mixEntries = Object.entries(report.failureMix) as Array<[FailureCategory, number]>;
	if (mixEntries.length > 0) {
		lines.push("Failure mix:");
		for (const [category, count] of [...mixEntries].sort((a, b) => b[1] - a[1])) {
			lines.push(`  ${category.padEnd(26)} ${count}`);
		}
	}
	lines.push(`Spend: $${report.totalCostUsd.toFixed(4)} total, $${report.avgCostUsd.toFixed(4)} avg per analyzed run (worker-computed; unpriced models contribute 0)`);
	const tokenTotal =
		report.tokens.input + report.tokens.output + report.tokens.cacheRead + report.tokens.cacheWrite;
	lines.push(
		`Tokens: ${tokenTotal} total (input ${report.tokens.input}, output ${report.tokens.output}, cache read ${report.tokens.cacheRead}, cache write ${report.tokens.cacheWrite})`,
	);
	if (tokenTotal > 0) {
		lines.push(`Cache reads: ${percent(report.tokens.cacheRead / tokenTotal)} of billed/processed tokens`);
	}
	if (report.models.length > 0) {
		lines.push("By model:");
		for (const stats of report.models) {
			lines.push(`  ${stats.model.padEnd(34)} ${stats.runs} run(s)  open ${stats.opened} (${percent(stats.openRate)})`);
		}
	}
	if (report.otherShare > 0.1) {
		lines.push(`warning: ${percent(report.otherShare)} of analyzed runs failed as "other" — the failure taxonomy is missing a category`);
	}
	return lines.join("\n");
}
