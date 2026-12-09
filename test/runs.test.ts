import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	makeRunId,
	normalizeRunRecord,
	RUN_SCHEMA_VERSION,
	type RunRecord,
	readRunRecords,
	writeRunRecord,
} from "../src/runs.ts";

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
		reproEvidence: undefined,
		suiteEvidence: undefined,
		baseCommit: "abc123",
		diffStat: undefined,
		replayOf: undefined,
		containerImage: undefined,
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
		expect(written).toEqual({ ...record, schemaVersion: RUN_SCHEMA_VERSION });
		expect(path.endsWith(`${record.id}.json`)).toBe(true);
	});

	it("formats the run id as date plus issue number", () => {
		const id = makeRunId(new Date(2026, 10, 14, 9, 3, 7), 42);
		expect(id).toBe("20261114-090307-issue42");
	});

	it("reads every parseable record back and skips corrupt files", async () => {
		const dir = await mkdtemp(join(tmpdir(), "issuepilot-runs-"));
		const first = sampleRecord();
		const second = { ...sampleRecord(), id: "20261114-120001-issue42-xyz" };
		await writeRunRecord(dir, first);
		await writeRunRecord(dir, second);
		await writeFile(join(dir, "corrupt.json"), "{ not json", "utf8");
		await writeFile(join(dir, "notes.txt"), "ignored", "utf8");

		const records = await readRunRecords(dir);
		expect(records.map((record) => record.id).sort()).toEqual([first.id, second.id]);
	});

	it("reclassifies unversioned records from their canonical outcome prefix", () => {
		const legacy = {
			...sampleRecord(),
			schemaVersion: undefined,
			status: "failed" as const,
			failureCategory: "other" as const,
			outcome: "Worker error: network down",
		};
		expect(normalizeRunRecord(legacy)).toMatchObject({
			failureCategory: "infra_error",
			schemaVersion: RUN_SCHEMA_VERSION,
		});
		expect(
			normalizeRunRecord({ ...legacy, outcome: "Budget exceeded (100000-token cap); task aborted." }),
		).toMatchObject({ failureCategory: "budget" });
		expect(
			normalizeRunRecord({ ...legacy, outcome: "Reproduction evidence rejected: repro passed at base" }),
		).toMatchObject({ failureCategory: "no_reproduction_evidence" });
	});

	it("keeps versioned records and deliberate categories unchanged", () => {
		const versioned = {
			...sampleRecord(),
			status: "failed" as const,
			schemaVersion: RUN_SCHEMA_VERSION,
			failureCategory: "other" as const,
		};
		expect(normalizeRunRecord(versioned)).toBe(versioned);
		const deliberate = {
			...sampleRecord(),
			status: "failed" as const,
			schemaVersion: undefined,
			failureCategory: "tests_failed" as const,
		};
		expect(normalizeRunRecord(deliberate)).toBe(deliberate);
	});

	it("returns an empty list for a missing runs directory", async () => {
		expect(await readRunRecords(join(tmpdir(), "issuepilot-nope-123"))).toEqual([]);
	});
});
