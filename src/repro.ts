/**
 * Reproduction evidence: locate the agent's repro script (`.issuepilot/repro.*`)
 * and rerun it twice — against the base commit it must fail, against the fix it
 * must pass. Both runs are executed by the worker, so the evidence never rests
 * on the agent's self-report.
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { checkoutBranch, checkoutCommit } from "./git.ts";
import type { ReproEvidence } from "./runs.ts";

/** Wall-clock cap for one repro run; a hanging repro is evidence of nothing. */
const REPRO_TIMEOUT_MS = 120_000;

export type ReproVerification =
	| { ok: true; evidence: ReproEvidence }
	| { ok: false; reason: string };

interface RunResult {
	code: number;
	output: string;
}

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

/**
 * Run the repro command in the repo checkout and capture exit code plus an
 * output tail. A non-zero exit is a result, not an error: the base run is
 * supposed to fail.
 */
function runRepro(command: string[], cwd: string): Promise<RunResult> {
	return new Promise((resolve) => {
		execFile(
			command[0],
			command.slice(1),
			{ cwd, timeout: REPRO_TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
			(error, stdout, stderr) => {
				const killed = error !== null && "killed" in error && error.killed === true;
				const code = killed ? 124 : typeof error?.code === "number" ? error.code : error ? 1 : 0;
				const combined = `${stdout}\n${stderr}`.trim();
				const output = killed
					? `${combined.slice(-1500)}\n[timed out after ${REPRO_TIMEOUT_MS / 1000}s]`.trim()
					: combined.slice(-1500);
				resolve({ code, output });
			},
		);
	});
}

function summarizeRun(run: RunResult): string {
	return `exit ${run.code}${run.output ? `\n${run.output}` : ""}`;
}

/**
 * Verify reproduction evidence for a committed fix. The worktree must be clean
 * and on the fix branch; on return it is on the fix branch again regardless of
 * the verdict.
 */
export async function verifyReproduction(options: { worktree: string; base: string; branch: string }): Promise<ReproVerification> {
	const { worktree, base, branch } = options;

	let entries: string[];
	try {
		entries = await readdir(join(worktree, ".issuepilot"));
	} catch {
		return { ok: false, reason: "no .issuepilot/repro.* script was committed with the fix" };
	}
	const scriptName = entries.find((entry) => /^repro\.[^.]+$/i.test(entry));
	if (!scriptName) return { ok: false, reason: "no .issuepilot/repro.* script was committed with the fix" };

	const script = `.issuepilot/${scriptName}`;
	const command = reproCommand(script);
	if (!command) return { ok: false, reason: `unsupported repro script type: ${scriptName}` };

	const fixRun = await runRepro(command, worktree);
	if (fixRun.code !== 0) {
		return { ok: false, reason: `repro script failed on the fixed code (exit ${fixRun.code})\n${fixRun.output.slice(-800)}` };
	}

	// Copy the script out first: at the base commit it is not tracked, so the
	// checkout would remove it from the worktree.
	const tempCopy = join(tmpdir(), `issuepilot-repro-${randomUUID()}${extname(scriptName)}`);
	await copyFile(join(worktree, script), tempCopy);

	await checkoutCommit(worktree, base);
	let baseRun: RunResult;
	try {
		// The base commit does not track the script, so its directory may be gone.
		await mkdir(join(worktree, ".issuepilot"), { recursive: true });
		await copyFile(tempCopy, join(worktree, script));
		baseRun = await runRepro(command, worktree);
	} finally {
		// Remove our untracked copy before switching back: git refuses to
		// check out a branch over an untracked file it also tracks.
		await rm(join(worktree, script), { force: true });
		await checkoutBranch(worktree, branch);
		if (!existsSync(join(worktree, script))) await copyFile(tempCopy, join(worktree, script));
	}

	if (baseRun.code === 0) {
		return { ok: false, reason: "repro script passed against the base commit — it does not reproduce the reported bug" };
	}
	return {
		ok: true,
		evidence: { script, baseRun: summarizeRun(baseRun), fixRun: summarizeRun(fixRun) },
	};
}
