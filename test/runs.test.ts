import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeRunId, writeRunRecord, type RunRecord } from "../src/runs.ts";

function sampleRecord(): RunRecord {
	return {
		id: "20261114-120000-issue42-abc",
		repo: "owner/repo",
		issue: 42,
		status: "pr_opened",
		failureCategory: undefined,
		outcome: "Draft PR opened: https://github.com/owner/repo/pull/7",
		prUrl: "https://github.com/owner/repo/pull/7",
		branch: "issuepilot/issue-42-abc",
		model: "anthropic/claude-sonnet-4-5",
		phases: { startedAt: 1_000, finishedAt: 2_000 },
		costUsd: 0.12,
		tokens: { input: 100, output: 50, cacheRead: 10, cacheWrite: 5 },
		blockedCommands: [],
	};
}

describe("run records", () => {
	it("writes a JSON record to the runs directory", async () => {
		const dir = await mkdtemp(join(tmpdir(), "issuepilot-runs-"));
		const record = sampleRecord();
		const path = await writeRunRecord(dir, record);
		const written = JSON.parse(await readFile(path, "utf8")) as RunRecord;
		expect(written).toEqual(record);
		expect(path.endsWith(`${record.id}.json`)).toBe(true);
	});

	it("formats the run id as date plus issue number", () => {
		const id = makeRunId(new Date(2026, 10, 14, 9, 3, 7), 42);
		expect(id).toBe("20261114-090307-issue42");
	});
});
