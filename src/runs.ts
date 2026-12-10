/**
 * Run records: one JSON file per run under runs/. The record is the single
 * data layer shared by `run` (writes) and the future `eval` command (reads).
 */

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";

export type RunStatus = "pr_opened" | "failed" | "budget_exceeded";

/** Stamp on records written by this version; absent means a legacy record. */
export const RUN_SCHEMA_VERSION = 1;

/**
 * Failure categories, mirroring the canonical table in the product doc
 * (issuepilot-product-v2.md §6.5). Eval statistics exclude `infra_error`;
 * `other` should stay below 10% — anything else means missing taxonomy.
 */
export type FailureCategory =
	| "no_changes"
	| "needs_design_decision"
	| "pre_existing_failure"
	| "cannot_reproduce"
	| "no_reproduction_evidence"
	| "tests_failed"
	| "suite_not_runnable"
	| "gate_blocked"
	| "diff_too_large"
	| "budget"
	| "infra_error"
	| "other";

/** Worker-rerun proof that the repro script fails at base and passes at the fix. */
export interface ReproEvidence {
	/** Repo-relative path of the repro script. */
	script: string;
	/** Exit code and output tail of the run against the base commit (must fail). */
	baseRun: string;
	/** Exit code and output tail of the run against the fix (must pass). */
	fixRun: string;
}

/** Worker-rerun result for the project test suite, when the repo has one. */
export interface SuiteEvidence {
	/** Fixed command the worker ran; the test script itself is read from package.json. */
	command: string;
	/** passed = green on the fix; pre_existing_failure = also red at the base commit. */
	status: "passed" | "pre_existing_failure";
	/** Exit code and output tail of the suite run against the fix. */
	fixRun: string;
	/** Exit code and output tail of the suite run against the base commit, when compared. */
	baseRun: string | undefined;
}

export interface PhaseTiming {
	/** Epoch milliseconds when the agent run started. */
	startedAt: number;
	/** Epoch milliseconds when the agent run settled. */
	finishedAt: number | undefined;
}

export interface RunRecord {
	/** Schema stamp; absent in records written before the taxonomy was stable. */
	schemaVersion?: number;
	/** Short run id, used as the file name stem. */
	id: string;
	repo: string;
	issue: number;
	status: RunStatus;
	/** Set when status is not pr_opened. */
	failureCategory: FailureCategory | undefined;
	/** Human-readable outcome: PR URL, failure reason, or budget note. */
	outcome: string;
	/** URL of the opened draft PR, when status is pr_opened. */
	prUrl: string | undefined;
	/** Reproduction evidence from the worker's rerun, when the fix was delivered. */
	reproEvidence: ReproEvidence | undefined;
	/** Test-suite evidence from the worker's rerun, when the repo has a test script. */
	suiteEvidence: SuiteEvidence | undefined;
	/** Commit the clone started from; the eval replay baseline (fix commit's parent). */
	baseCommit: string | undefined;
	/** Branch the fix was pushed to. */
	branch: string | undefined;
	/** `git diff --stat` of the delivered fix, when the worker reached the change check. */
	diffStat: string | undefined;
	/** Set on dry-run records produced by `issuepilot replay`; names the source run. */
	replayOf: string | undefined;
	/** Docker image the agent bash ran in (per-run container isolation); undefined = host shell. */
	containerImage: string | undefined;
	model: string | undefined;
	phases: PhaseTiming;
	/** Spend in USD: worker-computed from catalog rates when available, else the provider-reported sum. */
	costUsd: number;
	/** Cumulative token usage. */
	tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
	/** Dangerous commands the safety gate blocked. */
	blockedCommands: string[];
	/** Character count of the loaded explicit project context file, when ISSUEPILOT_CONTEXT_FILE is set and the file loaded. */
	contextFileChars?: number;
	/** Character count of the run scratchpad content at finish, when ISSUEPILOT_SCRATCHPAD is on; undefined when empty. */
	scratchpadChars?: number;
	/** Character count of the generated repo map text, when ISSUEPILOT_REPO_MAP is on. */
	repoMapChars?: number;
	/** Repo map delivery mode in effect, when ISSUEPILOT_REPO_MAP is on. */
	repoMapMode?: "tool" | "prompt";
	/**
	 * Worker-counted tool calls at finish, written only when a memory feature
	 * is enabled — the A/B decomposition metric for exploration cost.
	 */
	toolCalls?: Partial<Record<"read" | "grep" | "bash" | "repo_map" | "scratchpad", number>>;
}

function pad(n: number): string {
	return String(n).padStart(2, "0");
}

/** Build a file-name-safe run id, e.g. `20261114-093012-issue42`. */
export function makeRunId(now: Date, issue: number): string {
	return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-issue${issue}`;
}

/** Write a run record as `<runsDir>/<id>.json`, creating the directory if needed. */
export async function writeRunRecord(runsDir: string, record: RunRecord): Promise<string> {
	await mkdir(runsDir, { recursive: true });
	const file = `${runsDir}/${record.id}.json`;
	await writeFile(file, `${JSON.stringify({ ...record, schemaVersion: RUN_SCHEMA_VERSION }, null, "\t")}\n`, "utf8");
	return file;
}

/** Outcome prefixes that legacy records left in `other` can be classified by. */
const LEGACY_FAILURE_PREFIXES: Array<[RegExp, FailureCategory]> = [
	[/^Worker error:/i, "infra_error"],
	[/^Budget exceeded\b/i, "budget"],
	[/^Wall-clock timeout reached\b/i, "budget"],
	[/^Reproduction evidence rejected:/i, "no_reproduction_evidence"],
	[/^Diff guard rejected:/i, "diff_too_large"],
	[/^Agent reported FIXED but the worktree has no changes\./i, "no_changes"],
];

/**
 * Reclassify unversioned records whose `other`/missing category can be read
 * from a canonical outcome prefix. Records with a deliberate category and all
 * new records are returned unchanged, so this never rewrites a resolved verdict.
 */
export function normalizeRunRecord(record: RunRecord): RunRecord {
	if (record.schemaVersion !== undefined) return record;
	if (record.status === "pr_opened") return record;
	if (record.failureCategory && record.failureCategory !== "other") return record;
	const outcome = record.outcome.trim();
	const category = LEGACY_FAILURE_PREFIXES.find(([prefix]) => prefix.test(outcome))?.[1];
	if (!category) return record;
	return { ...record, failureCategory: category, schemaVersion: RUN_SCHEMA_VERSION };
}

/** Read every parseable run record from `runsDir`; corrupt files are skipped. */
export async function readRunRecords(runsDir: string): Promise<RunRecord[]> {
	let entries: string[];
	try {
		entries = await readdir(runsDir);
	} catch {
		return [];
	}
	const records: RunRecord[] = [];
	for (const entry of entries.filter((name) => name.endsWith(".json")).sort()) {
		try {
			records.push(normalizeRunRecord(JSON.parse(await readFile(`${runsDir}/${entry}`, "utf8")) as RunRecord));
		} catch {
			// A corrupt record must not poison the aggregate.
		}
	}
	return records;
}
