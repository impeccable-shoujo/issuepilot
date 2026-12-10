/**
 * Reproduction evidence: locate the agent's repro script (`.issuepilot/repro.*`)
 * in the fix snapshot and rerun it twice — against the base snapshot it must
 * fail, against the fix snapshot it must pass. Both runs are executed by the
 * worker in disposable snapshots without `.git`, so the evidence never rests on
 * the agent's self-report and script side effects cannot touch the repository.
 */

import type { Dirent } from "node:fs";
import { copyFile, mkdir, readdir } from "node:fs/promises";
import { extname, join } from "node:path";
import { type CommandRunner, type CommandRunResult, hostCommandRunner } from "./command-run.ts";
import type { ReproEvidence } from "./runs.ts";

/** Wall-clock cap for one repro run; a hanging repro is evidence of nothing. */
const REPRO_TIMEOUT_MS = 120_000;

export type ReproVerification =
	| { ok: true; evidence: ReproEvidence }
	| { ok: false; reason: string };

/** One candidate way to run a repro: the binary to probe and the argv to execute. */
interface ReproCommand {
	interpreter: string;
	argv: string[];
}

/**
 * Locate the Python project root relative to a snapshot. Python adds the
 * *script's* directory (`.issuepilot/`) to sys.path, not the project root, so a
 * script importing project modules needs that root injected explicitly. A
 `pyproject.toml` at the root or one level down marks the project; "." is the
 * fallback for a flat layout.
 */
async function pythonProjectRoot(tree: string): Promise<string> {
	let entries: Dirent[];
	try {
		entries = await readdir(tree, { withFileTypes: true });
	} catch {
		return ".";
	}
	if (entries.some((entry) => entry.isFile() && entry.name === "pyproject.toml")) return ".";
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		try {
			if ((await readdir(join(tree, entry.name))).includes("pyproject.toml")) return entry.name;
		} catch {
			// Unreadable directory: not a usable project root.
		}
	}
	return ".";
}

/**
 * Candidate commands for a repro script, best first. Python prefers uv so the
 * worker resolves the repo's own interpreter and dependencies instead of
 * assuming a specific interpreter is preinstalled in the image. The runpy
 * wrapper injects the project root into sys.path and executes the script under
 * __main__, so scripts importing project packages work even though they live in
 * `.issuepilot/` while the package lives in a subdirectory like `backend/`.
 */
async function reproCommands(script: string, tree: string): Promise<ReproCommand[]> {
	switch (extname(script).toLowerCase()) {
		case ".js":
		case ".cjs":
		case ".mjs":
		case ".ts":
			return [{ interpreter: "node", argv: ["node", script] }];
		case ".py": {
			const projectRoot = await pythonProjectRoot(tree);
			const code = `import runpy,sys;sys.path.insert(0,${JSON.stringify(projectRoot)});sys.argv=[${JSON.stringify(script)}];runpy.run_path(${JSON.stringify(script)},run_name="__main__")`;
			const uvArgs = projectRoot === "." ? [] : ["--project", projectRoot];
			return [
				{ interpreter: "uv", argv: ["uv", "run", ...uvArgs, "python", "-c", code] },
				{ interpreter: "python3", argv: ["python3", "-c", code] },
				{ interpreter: "python", argv: ["python", "-c", code] },
			];
		}
		case ".sh":
			return [{ interpreter: "bash", argv: ["bash", script] }];
		default:
			return [];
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
	const candidates = await reproCommands(script, fixTree);
	if (candidates.length === 0) return { ok: false, reason: `unsupported repro script type: ${scriptName}` };

	let command: string[] | undefined;
	const unavailable: string[] = [];
	for (const candidate of candidates) {
		if (await interpreterAvailable(runFor, fixTree, candidate.interpreter)) {
			command = candidate.argv;
			break;
		}
		unavailable.push(candidate.interpreter);
	}
	if (!command) {
		return {
			ok: false,
			reason: `no repro interpreter available (tried ${unavailable.join(", ")}); ${INTERPRETER_HINT}`,
		};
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