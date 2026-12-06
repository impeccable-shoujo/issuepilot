/**
 * Suite verification: beyond the repro script, the worker reruns the project's
 * test suite before delivery. The command comes from ISSUEPILOT_TEST_COMMAND,
 * a package.json `test` script, a Python/pytest setup, or a Makefile `test`
 * target. A suite that passed at the base commit but fails on the fix rejects
 * the PR (`tests_failed`); a suite already failing at base is a pre-existing
 * condition and only recorded as evidence — it is not this fix's fault.
 */

import { exec } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type CommandRunner, type CommandRunResult, formatCommandOutput } from "./command-run.ts";
import { agentSafeEnv } from "./config.ts";
import type { SuiteEvidence } from "./runs.ts";

export type SuiteVerification =
	/** `evidence` is undefined when the repo has no detectable test script. */
	| { ok: true; evidence: SuiteEvidence | undefined }
	| { ok: false; reason: string; category: "tests_failed" | "suite_not_runnable" };

/** Output markers for a suite that never reached the test runner. */
const NOT_RUNNABLE_PATTERNS: readonly RegExp[] = [
	/command not found/i,
	/is not recognized as an internal or external command/i,
	/executable file not found/i,
	/missing script/i,
	/\bspawn\b[^\n]*\bENOENT\b/i,
	/npm ERR! code ENOENT/i,
];

/** True when the command could not run at all (missing binary/dependency), not when tests failed. */
export function suiteCouldNotRun(run: CommandRunResult): boolean {
	return run.code === 126 || run.code === 127 || NOT_RUNNABLE_PATTERNS.some((pattern) => pattern.test(run.output));
}

const FAILURE_LINE_PATTERNS: readonly RegExp[] = [
	/^not ok\s+\d+\s*-\s*(.+)$/i,
	/^(?:✖|✗|×)\s*(.+)$/,
	/^(?:FAIL|FAILED)\s+(.+)$/i,
	/^--- FAIL:\s*(.+)$/i,
	/^●\s*(.+)$/,
];

/**
 * Failure identifiers in a suite output, across common frameworks (TAP,
 * node:test, Jest/Vitest, pytest, Go). Used to compare a red base suite with a
 * red fix suite: only failures the base did not already have are regressions.
 */
export function failureSignatures(output: string): Set<string> {
	const signatures = new Set<string>();
	for (const line of output.split("\n")) {
		const text = line.trim();
		for (const pattern of FAILURE_LINE_PATTERNS) {
			const match = pattern.exec(text);
			if (!match) continue;
			const signature = match[1]
				.replace(/\s*\(\d+(?:\.\d+)?\s*(?:ms|s)\)\s*$/i, "")
				.replace(/\s+-\s+.*$/, "")
				.replace(/\s+/g, " ")
				.trim();
			if (signature) signatures.add(signature);
			break;
		}
	}
	return signatures;
}

/** Failures present on the fix but not at base; undefined when the output has no parseable failures. */
export function newFailures(baseOutput: string, fixOutput: string): string[] | undefined {
	const base = failureSignatures(baseOutput);
	const fix = failureSignatures(fixOutput);
	if (fix.size === 0) return undefined;
	return [...fix].filter((signature) => !base.has(signature));
}

export interface SuiteCommand {
	/** Raw argv, so the same command works through the host shell and container exec. */
	argv: string[];
	/** Human-readable form recorded in the run evidence. */
	label: string;
}

async function fileText(worktree: string, name: string): Promise<string | undefined> {
	try {
		return await readFile(join(worktree, name), "utf8");
	} catch {
		return undefined;
	}
}

/**
 * Parse the explicit override. Tokens are whitespace-separated and may not
 * contain shell metacharacters: both runners receive argv, but the host one
 * joins it into a shell command, so metacharacters would be an injection path.
 */
export function parseTestCommand(value: string | undefined): SuiteCommand | undefined {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;
	const argv = trimmed.split(/\s+/);
	if (argv.some((token) => /[;|&$<>()`"'\n\r]/.test(token))) {
		throw new Error("ISSUEPILOT_TEST_COMMAND must be plain whitespace-separated tokens without shell metacharacters");
	}
	return { argv, label: trimmed };
}

/** Detect the command that runs this repo's suite; undefined when none is declared. */
export async function detectSuite(worktree: string): Promise<SuiteCommand | undefined> {
	const override = parseTestCommand(process.env.ISSUEPILOT_TEST_COMMAND);
	if (override) return override;
	const packageJson = await fileText(worktree, "package.json");
	if (packageJson) {
		try {
			const parsed = JSON.parse(packageJson) as { scripts?: { test?: string } };
			if (parsed.scripts?.test) return { argv: ["npm", "test"], label: "npm test" };
		} catch {
			// A malformed package.json declares no usable suite.
		}
	}
	const pyproject = await fileText(worktree, "pyproject.toml");
	const pythonSetup =
		pyproject?.includes("[tool.pytest") ||
		(await fileText(worktree, "pytest.ini")) !== undefined ||
		(await fileText(worktree, "tox.ini")) !== undefined ||
		(await fileText(worktree, "setup.cfg"))?.includes("[tool:pytest]");
	if (pythonSetup) return { argv: ["python", "-m", "pytest", "-q"], label: "python -m pytest -q" };
	const makefile = await fileText(worktree, "Makefile");
	if (/^test\s*:/m.test(makefile ?? "")) return { argv: ["make", "test"], label: "make test" };
	return undefined;
}

function looksLikeTest(path: string): boolean {
	const name = path.split("/").at(-1) ?? "";
	return /(^|[/._-])(tests?|specs?|__tests__)([/._-]|$)/i.test(path) || /(^|[._-])(test|spec)\.[^.]+$/i.test(name);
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
 * Verify the test suite for a committed fix. The fix snapshot is run first; on
 * failure the base snapshot is compared. A suite that fails on the fix without
 * a base-commit comparison (no test script at base) also rejects the PR. Both
 * trees carry no `.git`, so suite side effects stay in the disposable snapshot.
 * The runner factory decides where the untrusted suite executes: the host
 * worktree by default, or the run's verification container.
 */
export async function verifySuite(options: {
	/** Snapshot of the fix commit. */
	fixTree: string;
	/** Snapshot of the base commit. */
	baseTree: string;
	timeoutMs: number;
	/** Runner factory; the worker routes it into the verification container. */
	runFor?: (dir: string) => CommandRunner;
	/** Files added by the fix relative to base, used when no suite is detected. */
	addedFiles?: string[];
	/** Optional dependency/setup command run in each snapshot before the suite. */
	setupCommand?: string;
}): Promise<SuiteVerification> {
	const { fixTree, baseTree, timeoutMs } = options;
	const runFor = options.runFor ?? ((dir: string) => hostSuiteRunner(dir));
	let setup: SuiteCommand | undefined;
	try {
		setup = parseTestCommand(options.setupCommand);
	} catch (error) {
		return { ok: false, category: "suite_not_runnable", reason: error instanceof Error ? error.message : String(error) };
	}
	let suite: SuiteCommand | undefined;
	try {
		suite = await detectSuite(fixTree);
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error), category: "suite_not_runnable" };
	}
	if (!suite) {
		const added = (options.addedFiles ?? []).filter(looksLikeTest);
		if (added.length > 0) {
			return {
				ok: false,
				reason: `fix adds test files (${added.join(", ")}) but no test suite command was detected; set ISSUEPILOT_TEST_COMMAND`,
				category: "suite_not_runnable",
			};
		}
		return { ok: true, evidence: undefined };
	}
	const runSetup = async (tree: string, label: string): Promise<SuiteVerification | undefined> => {
		if (!setup) return undefined;
		const result = await runFor(tree)(setup.argv, timeoutMs);
		if (result.code === 0) return undefined;
		return {
			ok: false,
			category: "suite_not_runnable",
			reason: `setup command failed on the ${label} snapshot (exit ${result.code}); the snapshot is not runnable\n${result.output}`,
		};
	};
	const fixSetup = await runSetup(fixTree, "fix");
	if (fixSetup) return fixSetup;
	const runFix = runFor(fixTree);

	const fixRun = await runFix(suite.argv, timeoutMs);
	if (fixRun.code === 0) {
		return {
			ok: true,
			evidence: { command: suite.label, status: "passed", fixRun: summarizeRun(fixRun), baseRun: undefined },
		};
	}
	if (suiteCouldNotRun(fixRun)) {
		return {
			ok: false,
			category: "suite_not_runnable",
			reason: `test suite could not run on the fixed code (exit ${fixRun.code}); the verification image or worktree is missing the repo's dependencies\n${fixRun.output}`,
		};
	}

	// The suite fails on the fix. Compare against the base snapshot: already red
	// there means pre-existing; green there means the fix broke it.
	const baseSuite = await detectSuite(baseTree);
	if (!baseSuite) {
		return {
			ok: false,
			category: "tests_failed",
			reason: `test suite fails on the fixed code (exit ${fixRun.code}) and the base commit has no test script to compare against\n${fixRun.output}`,
		};
	}
	const baseSetup = await runSetup(baseTree, "base");
	if (baseSetup) return baseSetup;
	const baseRun = await runFor(baseTree)(suite.argv, timeoutMs);
	if (suiteCouldNotRun(baseRun)) {
		return {
			ok: false,
			category: "suite_not_runnable",
			reason: `the test suite could not run at the base commit (exit ${baseRun.code}), so the fix's suite result cannot be compared\n${baseRun.output}`,
		};
	}
	if (baseRun.code === 0) {
		return {
			ok: false,
			category: "tests_failed",
			reason: `test suite passed at the base commit but fails on the fixed code (exit ${fixRun.code})\n${fixRun.output}`,
		};
	}
	// Both commits are red. A pre-existing failure is not a licence to add new
	// ones: compare the failure identifiers (TAP / node:test / Jest / pytest /
	// Go) and reject when the fix introduces failures the base did not have.
	const added = newFailures(baseRun.output, fixRun.output);
	if (added === undefined) {
		if (baseRun.output.trim() !== fixRun.output.trim()) {
			return {
				ok: false,
				category: "tests_failed",
				reason: `the suite fails at both commits but the failure sets could not be parsed, so the regression cannot be ruled out\nfix output:\n${fixRun.output}\nbase output:\n${baseRun.output}`,
			};
		}
	} else if (added.length > 0) {
		return {
			ok: false,
			category: "tests_failed",
			reason: `the fix introduces ${added.length} new test failure(s):\n${added.slice(0, 10).join("\n")}\n\nfix output:\n${fixRun.output}`,
		};
	}
	return {
		ok: true,
		evidence: {
			command: suite.label,
			status: "pre_existing_failure",
			fixRun: summarizeRun(fixRun),
			baseRun: summarizeRun(baseRun),
		},
	};
}
