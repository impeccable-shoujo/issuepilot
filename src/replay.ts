/**
 * Comparison view for `issuepilot replay`: the original run and its dry-run
 * redo share a base commit, so differences in verdict, diff, and spend are
 * attributable to the prompt/model change under test rather than repo drift.
 */

import type { RunRecord } from "./runs.ts";

const RUN_ID = /^[A-Za-z0-9._-]+$/;

/** Validate a run id before it is used to select a record. */
export function validRunId(id: string): boolean {
	return RUN_ID.test(id) && !id.includes("..");
}

export function findRunRecord(records: RunRecord[], id: string): RunRecord | undefined {
	return records.find((record) => record.id === id);
}

function oneLine(value: string | undefined, max: number): string {
	if (!value) return "(none)";
	const flat = value.replace(/\s+/g, " ").trim();
	if (flat.length <= max) return flat;
	return `${flat.slice(0, max - 1)}…`;
}

function spend(record: RunRecord): string {
	return `$${record.costUsd.toFixed(4)}`;
}

function tokenSummary(record: RunRecord): string {
	const tokens = record.tokens;
	return `${tokens.input}/${tokens.output}/${tokens.cacheRead}/${tokens.cacheWrite}`;
}

function verdict(record: RunRecord): string {
	if (record.status === "pr_opened") return record.replayOf ? "deliverable (dry run)" : "deliverable (PR)";
	return record.status;
}

/** Render the side-by-side report printed to stdout after a replay finishes. */
export function renderReplayReport(original: RunRecord, replay: RunRecord): string {
	const rows: Array<[string, string, string]> = [
		["run id", original.id, replay.id],
		["status", verdict(original), verdict(replay)],
		["outcome", oneLine(original.outcome, 88), oneLine(replay.outcome, 88)],
		["failure category", original.failureCategory ?? "(none)", replay.failureCategory ?? "(none)"],
		["base commit", original.baseCommit ?? "(not recorded)", replay.baseCommit ?? "(not recorded)"],
		["diff stat", oneLine(original.diffStat, 110), oneLine(replay.diffStat, 110)],
		["cost (USD)", spend(original), spend(replay)],
		["tokens in/out/cache-r/cache-w", tokenSummary(original), tokenSummary(replay)],
		["model", original.model ?? "(settings default)", replay.model ?? "(settings default)"],
	];
	const labelWidth = Math.max(...rows.map(([label]) => label.length));
	const valueWidth = Math.max(...rows.map(([, before]) => before.length), 22);
	const lines: string[] = [];
	lines.push(`Replay comparison — ${original.repo}#${original.issue}`);
	lines.push(`Original run ${original.id} replayed at its recorded base commit (dry run).`);
	lines.push(`  ${"".padEnd(labelWidth)} ${"original".padEnd(valueWidth)}  replay`);
	for (const [label, before, after] of rows) {
		lines.push(`  ${label.padEnd(labelWidth)} ${before.padEnd(valueWidth)}  ${after}`);
	}
	lines.push("Replay writes a record but never comments, pushes, or opens a PR; eval excludes replay records.");
	lines.push("Issue text is fetched live, so edits to the issue after the original run are not replayed.");
	return lines.join("\n");
}
