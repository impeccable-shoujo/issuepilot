import { describe, expect, it } from "vitest";
import { findRunRecord, renderReplayReport, validRunId } from "../src/replay.ts";
import type { RunRecord } from "../src/runs.ts";

function record(overrides: Partial<RunRecord>): RunRecord {
	return {
		id: "run",
		repo: "owner/repo",
		issue: 42,
		status: "pr_opened",
		failureCategory: undefined,
		outcome: "Draft PR opened: https://github.com/owner/repo/pull/7",
		prUrl: undefined,
		reproEvidence: undefined,
		suiteEvidence: undefined,
		baseCommit: "abc1234",
		branch: undefined,
		diffStat: undefined,
		replayOf: undefined,
		containerImage: undefined,
		model: "prov/model-1",
		phases: { startedAt: 0, finishedAt: 1 },
		costUsd: 0.1,
		tokens: { input: 100, output: 20, cacheRead: 5, cacheWrite: 0 },
		blockedCommands: [],
		...overrides,
	};
}

describe("run id validation", () => {
	it("accepts typical run ids", () => {
		expect(validRunId("20261206-002754-issue10-ifcsdf")).toBe(true);
		expect(validRunId("run_1")).toBe(true);
		expect(validRunId("run.1")).toBe(true);
		expect(validRunId("abc1234")).toBe(true);
	});

	it("rejects empty ids, path traversal, and separators", () => {
		expect(validRunId("")).toBe(false);
		expect(validRunId("a..b")).toBe(false);
		expect(validRunId("../escape")).toBe(false);
		expect(validRunId("a/b")).toBe(false);
		expect(validRunId("a\\b")).toBe(false);
		expect(validRunId("a b")).toBe(false);
	});
});

describe("findRunRecord", () => {
	it("finds a record by id and returns undefined otherwise", () => {
		const records = [record({ id: "a" }), record({ id: "b" })];
		expect(findRunRecord(records, "b")?.id).toBe("b");
		expect(findRunRecord(records, "missing")).toBeUndefined();
	});
});

describe("renderReplayReport", () => {
	it("renders both runs' key fields side by side", () => {
		const original = record({ id: "orig", status: "pr_opened", diffStat: " src/x.ts | 2 +", costUsd: 0.12 });
		const replay = record({
			id: "replay",
			replayOf: "orig",
			status: "failed",
			failureCategory: "tests_failed",
			baseCommit: "abc1234",
			diffStat: undefined,
			costUsd: 0.05,
			model: "prov/model-2",
		});
		const report = renderReplayReport(original, replay);
		expect(report).toContain("owner/repo#42");
		expect(report).toContain("orig");
		expect(report).toContain("replay");
		expect(report).toContain("deliverable (PR)");
		expect(report).toContain("tests_failed");
		expect(report).toContain("abc1234");
		expect(report).toContain(" src/x.ts | 2 +");
		expect(report).toContain("$0.1200");
		expect(report).toContain("$0.0500");
		expect(report).toContain("prov/model-1");
		expect(report).toContain("prov/model-2");
	});

	it("shows the dry-run verdict and compresses or omits missing values", () => {
		const original = record({ id: "orig", status: "pr_opened" });
		const replay = record({ id: "replay", replayOf: "orig", status: "pr_opened", outcome: undefined });
		const report = renderReplayReport(original, replay);
		expect(report).toContain("deliverable (dry run)");
		expect(report).toContain("deliverable (PR)");
		expect(report).toContain("(none)");
	});

	it("truncates long outcome text to one line", () => {
		const original = record({ id: "orig", outcome: `long ${"x".repeat(200)}` });
		const replay = record({ id: "replay", replayOf: "orig", outcome: undefined });
		const report = renderReplayReport(original, replay);
		expect(report).not.toContain("x".repeat(200));
		expect(report.split("\n").find((line) => line.includes("long xx"))).toBeDefined();
	});

	it("marks records without a base commit as not recorded", () => {
		const original = record({ id: "orig", baseCommit: undefined });
		const report = renderReplayReport(original, record({ id: "replay", replayOf: "orig" }));
		expect(report).toContain("(not recorded)");
	});
});
