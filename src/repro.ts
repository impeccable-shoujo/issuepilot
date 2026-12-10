/**
 * Reproduction evidence: locate the agent's repro script (`.issuepilot/repro.*`)
 * in the fix snapshot and rerun it twice — against the base snapshot it must
 * fail, against the fix snapshot it must pass. Both runs are executed by the
 * worker in disposable snapshots without `.git`, so the evidence never rests on
 * the agent's self-report and script side effects cannot touch the repository.
 */

import { copyFile, mkdir, readdir } from "node:fs/promises";
import { extname, join } from "node:path";
import { type CommandRunner, type CommandRunResult, hostCommandRunner } from "./command-run.ts";
import type { ReproEvidence } from "./runs.ts";

/** Wall-clock cap for one repro run; a hanging repro is evidence of nothing. */
const REPRO_TIMEOUT_MS = 120_000;

export type ReproVerification =
	| { ok: true; evidence: ReproEvidence }
	| { ok: false; reason: string };

/** Interpreter command for a repro script; undefined for unsupported types. */
function reproCommand(script: string): string[] | undefined {
	switch (extname(script).toLowerCase()) {
		case ".js":
		case ".cjs":
		case ".mjs":
		case ".ts":
			return ["node", script];
		case ".py":
			return ["python", script];
		case ".sh":
			return ["bash", script];
		default:
			return undefined;
	}
}

const INTERPRETER_HINT =
	"commit a repro script in a language this environment supports (node: .js/.cjs/.mjs/.ts, python: .py, shell: .sh)";

/** Probe that the interpreter exists before running the script; a bare ENOENT exit would explain nothing. */
async function interpreterAvailable(
	runFor: (dir: string) => CommandRunner,
	tree: string,
	interpreter: string,
): Promise<boolean> {
	const probe = await runFor(tree)([interpreter, "--version"], 15_000);
	return probe.code === 0;
}

/** Run one repro command in the repo checkout and capture exit code plus an output tail. */
function summarizeRun(run: CommandRunResult): string {
	return `exit ${run.code}${run.output ? `\n${run.output}` : ""}`;
}

export interface ReproVerificationOptions {
	/** Snapshot of the fix commit (contains the repro script). */
	fixTree: string;
	/** Snapshot of the base commit the fix must be compared against. */
	baseTree: string;
	/** Runner factory; the worker routes it into the verification container. */
	runFor?: (dir: string) => CommandRunner;
	/** Wall-clock cap for each run; the worker passes the remaining run budget. */
	timeoutMs?: number;
}

/**
 * Verify reproduction evidence for a committed fix. The fix snapshot is run
 * first; the same script is then copied into the base snapshot. Neither tree
 * carries `.git`, so the script cannot rewrite repository metadata or leave
 * changes behind for a later checkout.
 */
export async function verifyReproduction(options: ReproVerificationOptions): Promise<ReproVerification> {
	const { fixTree, baseTree } = options;
	const runFor = options.runFor ?? ((dir: string) => hostCommandRunner(dir));
	const timeoutMs = Math.max(1, options.timeoutMs ?? REPRO_TIMEOUT_MS);

	let entries: string[];
	try {
		entries = await readdir(join(fixTree, ".issuepilot"));
	} catch {
		return { ok: false, reason: "no .issuepilot/repro.* script was committed with the fix" };
	}
	const scriptName = entries.find((entry) => /^repro\.[^.]+$/i.test(entry));
	if (!scriptName) return { ok: false, reason: "no .issuepilot/repro.* script was committed with the fix" };

	const script = `.issuepilot/${scriptName}`;
	const command = reproCommand(script);
	if (!command) return { ok: false, reason: `unsupported repro script type: ${scriptName}` };

	if (!(await interpreterAvailable(runFor, fixTree, command[0]))) {
		return { ok: false, reason: `repro interpreter "${command[0]}" is not available in this environment; ${INTERPRETER_HINT}` };
	}

	const fixRun = await runFor(fixTree)(command, timeoutMs);
	if (fixRun.code !== 0) {
		return { ok: false, reason: `repro script failed on the fixed code (exit ${fixRun.code})\n${fixRun.output.slice(-800)}` };
	}

	// The base snapshot does not track the script, but its directory may still
	// exist if the script was added to an existing directory.
	await mkdir(join(baseTree, ".issuepilot"), { recursive: true });
	await copyFile(join(fixTree, script), join(baseTree, script));
	const baseRun = await runFor(baseTree)(command, timeoutMs);

	if (baseRun.code === 0) {
		return { ok: false, reason: "repro script passed against the base commit — it does not reproduce the reported bug" };
	}
	return {
		ok: true,
		evidence: { script, baseRun: summarizeRun(baseRun), fixRun: summarizeRun(fixRun) },
	};
}