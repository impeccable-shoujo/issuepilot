import { describe, expect, it } from "vitest";
import { filterRunRecords, parseSinceDate, renderReport, summarizeRuns } from "../src/eval.ts";
import type { RunRecord } from "../src/runs.ts";

function record(overrides: Partial<RunRecord>): RunRecord {
	return {
		id: "run",
		repo: "owner/repo",
		issue: 42,
		status: "failed",
		failureCategory: "other",
		outcome: "",
		prUrl: undefined,
		reproEvidence: undefined,
		suiteEvidence: undefined,
		baseCommit: undefined,
		branch: undefined,
		diffStat: undefined,
		replayOf: undefined,
		containerImage: undefined,
		model: "prov/model-1",
		phases: { startedAt: 0, finishedAt: 1 },
		costUsd: 0.1,
		tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		blockedCommands: [],
		...overrides,
	};
}

describe("summarizeRuns", () => {
	it("excludes infra_error from the analyzed set and the open rate", () => {
		const report = summarizeRuns([
			record({ id: "a", status: "pr_opened", failureCategory: undefined, model: "prov/model-1" }),
			record({ id: "b", status: "failed", failureCategory: "infra_error", model: "prov/model-1" }),
		]);
		expect(report.totalRecords).toBe(2);
		expect(report.analyzed).toBe(1);
		expect(report.opened).toBe(1);
		expect(report.openRate).toBe(1);
	});

	it("aggregates the failure mix and flags an other share above 10%", () => {
		const report = summarizeRuns([
			record({ id: "1", failureCategory: "cannot_reproduce" }),
			record({ id: "2", failureCategory: "cannot_reproduce" }),
			record({ id: "3", failureCategory: "tests_failed" }),
			record({ id: "4", failureCategory: "other" }),
			record({ id: "5", failureCategory: "other" }),
		]);
		expect(report.failureMix).toEqual({ cannot_reproduce: 2, tests_failed: 1, other: 2 });
		expect(report.otherShare).toBeCloseTo(0.4);
	});

	it("keeps an other share of ten percent or below unflagged", () => {
		const report = summarizeRuns([
			...Array.from({ length: 9 }, (_, index) => record({ id: `ok${index}`, status: "pr_opened", failureCategory: undefined })),
			record({ id: "x", failureCategory: "other" }),
		]);
		expect(report.otherShare).toBeCloseTo(0.1);
	});

	it("normalizes legacy records before computing the failure mix", () => {
		const report = summarizeRuns([
			record({ id: "legacy", outcome: "Worker error: network down", failureCategory: "other" }),
			record({ id: "legacy-2", outcome: "Worker error: No API key found for bailian", failureCategory: "other" }),
			record({
				id: "current",
				outcome: "Worker error: network down",
				failureCategory: "other",
				schemaVersion: 1,
			}),
		]);
		expect(report.analyzed).toBe(1);
		expect(report.failureMix).toEqual({ other: 1 });
	});

	it("breaks stats down per model, most runs first", () => {
		const report = summarizeRuns([
			record({ id: "a", status: "pr_opened", failureCategory: undefined, model: "prov/m1" }),
			record({ id: "b", status: "failed", failureCategory: "cannot_reproduce", model: "prov/m1" }),
			record({ id: "c", status: "pr_opened", failureCategory: undefined, model: "prov/m2" }),
			record({ id: "d", status: "failed", failureCategory: "cannot_reproduce", model: undefined }),
		]);
		expect(report.models).toEqual([
			{ model: "prov/m1", runs: 2, opened: 1, openRate: 0.5 },
			{ model: "prov/m2", runs: 1, opened: 1, openRate: 1 },
			{ model: "(settings default)", runs: 1, opened: 0, openRate: 0 },
		]);
		expect(report.totalCostUsd).toBeCloseTo(0.4);
		expect(report.avgCostUsd).toBeCloseTo(0.1);
	});

	it("sums token totals for analyzed runs, including unpriced models", () => {
		const report = summarizeRuns([
			record({
				id: "a",
				status: "pr_opened",
				failureCategory: undefined,
				costUsd: 0,
				tokens: { input: 100, output: 20, cacheRead: 300, cacheWrite: 5 },
			}),
			record({
				id: "b",
				failureCategory: "cannot_reproduce",
				costUsd: 0,
				tokens: { input: 50, output: 10, cacheRead: 150, cacheWrite: 0 },
			}),
		]);
		expect(report.tokens).toEqual({ input: 150, output: 30, cacheRead: 450, cacheWrite: 5 });
		const text = renderReport(report);
		expect(text).toContain("Tokens: 635 total");
		expect(text).toContain("unpriced models contribute 0");
	});
});

describe("eval filters", () => {
	it("parses a local-date lower bound and rejects malformed dates", () => {
		expect(parseSinceDate("2026-12-01")).toBe(new Date(2026, 11, 1).getTime());
		expect(parseSinceDate("2026-02-30")).toBeUndefined();
		expect(parseSinceDate("12/01/2026")).toBeUndefined();
	});

	it("filters by repo, model, and start date", () => {
		const records = [
			record({ id: "old", repo: "a/b", model: "m1", phases: { startedAt: new Date(2026, 10, 30).getTime(), finishedAt: 1 } }),
			record({ id: "new-m1", repo: "a/b", model: "m1", phases: { startedAt: new Date(2026, 11, 1).getTime(), finishedAt: 1 } }),
			record({ id: "new-m2", repo: "a/b", model: "m2", phases: { startedAt: new Date(2026, 11, 2).getTime(), finishedAt: 1 } }),
			record({ id: "other-repo", repo: "c/d", model: "m1", phases: { startedAt: new Date(2026, 11, 2).getTime(), finishedAt: 1 } }),
		];
		const since = parseSinceDate("2026-12-01");
		expect(filterRunRecords(records, { since }).map((item) => item.id)).toEqual(["new-m1", "new-m2", "other-repo"]);
		expect(filterRunRecords(records, { since, repo: "a/b", model: "m1" }).map((item) => item.id)).toEqual(["new-m1"]);
	});

	it("excludes replay records by default and restores them with includeReplay", () => {
		const records = [
			record({ id: "real", status: "pr_opened", failureCategory: undefined }),
			record({ id: "dry", status: "pr_opened", failureCategory: undefined, replayOf: "real" }),
		];
		expect(filterRunRecords(records, {}).map((item) => item.id)).toEqual(["real"]);
		expect(filterRunRecords(records, { includeReplay: true }).map((item) => item.id)).toEqual(["real", "dry"]);
	});
});

describe("renderReport", () => {
	it("prints the open rate, failure mix, spend, and per-model lines", () => {
		const text = renderReport(
			summarizeRuns([
				record({ id: "a", status: "pr_opened", failureCategory: undefined, model: "prov/m1" }),
				record({ id: "b", failureCategory: "infra_error" }),
				record({ id: "c", failureCategory: "cannot_reproduce", model: "prov/m1" }),
			]),
		);
		expect(text).toContain("3 run(s) (1 infra_error excluded)");
		expect(text).toContain("PR open rate: 50% (1/2 analyzed)");
		expect(text).toContain("cannot_reproduce");
		expect(text).toContain("prov/m1");
		expect(text).not.toContain("warning:");
	});

	it("warns when the other share exceeds ten percent", () => {
		const report = summarizeRuns(summarRunsOtherHeavy());
		const text = renderReport(report);
		expect(text).toContain("failure taxonomy is missing a category");
	});
});

function summarRunsOtherHeavy(): RunRecord[] {
	return [
		record({ id: "1", status: "pr_opened", failureCategory: undefined }),
		record({ id: "2", failureCategory: "other" }),
		record({ id: "3", failureCategory: "other" }),
	];
}
