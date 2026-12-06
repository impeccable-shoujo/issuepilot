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
import { type CommandRunner, type CommandRunResult, formatCommandOutput } from "./command-run.ts";
import { agentSafeEnv } from "./config.ts";
import { checkoutBranch, checkoutCommit } from "./git.ts";
import type { SuiteEvidence } from "./runs.ts";

export type SuiteVerification =
	/** `evidence` is undefined when the repo has no detectable test script. */
	| { ok: true; evidence: SuiteEvidence | undefined }
	| { ok: false; reason: string };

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

/** Host runner: shell exec of the fixed npm command in the worktree. */
function hostSuiteRunner(cwd: string): CommandRunner {
	return (command, timeoutMs) =>
		new Promise((resolve) => {
			exec(command.join(" "), { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024, env: agentSafeEnv() }, (error, stdout, stderr) => {
				const timedOut = error !== null && "killed" in error && error.killed === true;
				const code = timedOut ? 124 : typeof error?.code === "number" ? error.code : error ? 1 : 0;
				resolve({ code, output: formatCommandOutput(`${stdout}\n${stderr}`.trim(), timedOut, 1500, timeoutMs) });
			});
		});
}

function summarizeRun(run: CommandRunResult): string {
	return `exit ${run.code}${run.output ? `\n${run.output}` : ""}`;
}

/**
 * Verify the test suite for a committed fix. The worktree must be clean and on
 * the fix branch; on return it is on the fix branch again regardless of the
 * verdict. Fails closed: a suite that fails on the fix without a base-commit
 * comparison (no test script at base) also rejects the PR. The runner decides
 * where the untrusted suite executes: the host worktree by default, or the
 * run's container when one is active.
 */
export async function verifySuite(options: {
	worktree: string;
	base: string;
	branch: string;
	timeoutMs: number;
	run?: CommandRunner;
}): Promise<SuiteVerification> {
	const { worktree, base, branch, timeoutMs } = options;
	if (!(await testScript(worktree))) return { ok: true, evidence: undefined };
	const runSuite: CommandRunner = options.run ?? hostSuiteRunner(worktree);
	// The command is fixed — npm reads the script from package.json itself, so
	// repo content is never interpolated into the worker's command line. The
	// host path goes through a shell (npm is a .cmd shim on Windows); the
	// container path runs argv directly inside the image's PATH.
	const npmTest = ["npm", "test"];

	const fixRun = await runSuite(npmTest, timeoutMs);
	if (fixRun.code === 0) {
		return {
			ok: true,
			evidence: { command: "npm test", status: "passed", fixRun: summarizeRun(fixRun), baseRun: undefined },
		};
	}

	// The suite fails on the fix. Compare against the base commit: already red
	// there means pre-existing; green there means the fix broke it.
	await checkoutCommit(worktree, base);
	let baseRun: CommandRunResult | undefined;
	try {
		if (await testScript(worktree)) baseRun = await runSuite(npmTest, timeoutMs);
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
