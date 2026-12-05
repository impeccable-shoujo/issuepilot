/**
 * Suite verification: beyond the repro script, the worker reruns the project's
 * test suite (the package.json "test" script, via `npm test`) before delivery.
 * A suite that passed at the base commit but fails on the fix rejects the PR
 * (`tests_failed`); a suite already failing at base is a pre-existing condition
 * and only recorded as evidence — it is not this fix's fault.
 */

import { exec } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { checkoutBranch, checkoutCommit } from "./git.ts";
import type { SuiteEvidence } from "./runs.ts";

export type SuiteVerification =
	/** `evidence` is undefined when the repo has no detectable test script. */
	| { ok: true; evidence: SuiteEvidence | undefined }
	| { ok: false; reason: string };

interface RunResult {
	code: number;
	output: string;
}

const OUTPUT_TAIL = 1500;

/** The repo's test script, or undefined when there is no package.json test entry. */
async function testScript(worktree: string): Promise<string | undefined> {
	let raw: string;
	try {
		raw = await readFile(join(worktree, "package.json"), "utf8");
	} catch {
		return undefined;
	}
	try {
		const parsed = JSON.parse(raw) as { scripts?: { test?: string } };
		return parsed.scripts?.test;
	} catch {
		return undefined;
	}
}

/**
 * Run `npm test` in the repo checkout and capture the exit code plus an output
 * tail. The command is fixed — npm reads the script from package.json itself,
 * so repo content is never interpolated into the worker's command line.
 */
function runSuite(cwd: string, timeoutMs: number): Promise<RunResult> {
	return new Promise((resolve) => {
		exec("npm test", { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
			const killed = error !== null && "killed" in error && error.killed === true;
			const code = killed ? 124 : typeof error?.code === "number" ? error.code : error ? 1 : 0;
			const combined = `${stdout}\n${stderr}`.trim();
			const output = killed
				? `${combined.slice(-OUTPUT_TAIL)}\n[timed out]`
				: combined.slice(-OUTPUT_TAIL);
			resolve({ code, output });
		});
	});
}

function summarizeRun(run: RunResult): string {
	return `exit ${run.code}${run.output ? `\n${run.output}` : ""}`;
}

/**
 * Verify the test suite for a committed fix. The worktree must be clean and on
 * the fix branch; on return it is on the fix branch again regardless of the
 * verdict. Fails closed: a suite that fails on the fix without a base-commit
 * comparison (no test script at base) also rejects the PR.
 */
export async function verifySuite(options: {
	worktree: string;
	base: string;
	branch: string;
	timeoutMs: number;
}): Promise<SuiteVerification> {
	const { worktree, base, branch, timeoutMs } = options;
	if (!(await testScript(worktree))) return { ok: true, evidence: undefined };

	const fixRun = await runSuite(worktree, timeoutMs);
	if (fixRun.code === 0) {
		return {
			ok: true,
			evidence: { command: "npm test", status: "passed", fixRun: summarizeRun(fixRun), baseRun: undefined },
		};
	}

	// The suite fails on the fix. Compare against the base commit: already red
	// there means pre-existing; green there means the fix broke it.
	await checkoutCommit(worktree, base);
	let baseRun: RunResult | undefined;
	try {
		if (await testScript(worktree)) baseRun = await runSuite(worktree, timeoutMs);
	} finally {
		await checkoutBranch(worktree, branch);
	}

	if (!baseRun) {
		return {
			ok: false,
			reason: `test suite fails on the fixed code (exit ${fixRun.code}) and the base commit has no test script to compare against\n${fixRun.output}`,
		};
	}
	if (baseRun.code === 0) {
		return {
			ok: false,
			reason: `test suite passed at the base commit but fails on the fixed code (exit ${fixRun.code})\n${fixRun.output}`,
		};
	}
	return {
		ok: true,
		evidence: {
			command: "npm test",
			status: "pre_existing_failure",
			fixRun: summarizeRun(fixRun),
			baseRun: summarizeRun(baseRun),
		},
	};
}
