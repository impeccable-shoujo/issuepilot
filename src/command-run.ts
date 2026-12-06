/**
 * The worker's untrusted-code runners: the repro script and the project test
 * suite execute untrusted repo content, so they run wherever the run's
 * container runs. One contract, two adapters:
 * - host: direct argv exec (no shell) in the worktree — the no-container path;
 * - container: raw argv through `docker exec` into the `/work` mount.
 * Both return the same {code, output} shape with the tail-slice and timeout
 * note applied, so evidence rendering stays identical either way.
 */

import { execFile } from "node:child_process";
import { agentSafeEnv } from "./config.ts";
import type { ContainerRun, ContainerRunResult } from "./container.ts";

export interface CommandRunResult {
	code: number;
	output: string;
}

/**
 * Run one command (raw argv, no shell) with a wall-clock cap. Timeout kills
 * map to code 124, matching the host convention.
 */
export type CommandRunner = (command: string[], timeoutMs: number) => Promise<CommandRunResult>;

/** Tail-slice plus timeout note — the shared evidence output format. */
export function formatCommandOutput(combined: string, timedOut: boolean, tail: number, timeoutMs: number): string {
	return timedOut ? `${combined.slice(-tail)}\n[timed out after ${timeoutMs / 1000}s]` : combined.slice(-tail);
}

/** Host adapter: `execFile` in `cwd`, binary-safe argv, no shell involved. */
export function hostCommandRunner(cwd: string): CommandRunner {
	return (command, timeoutMs) =>
		new Promise((resolve) => {
			execFile(
				command[0],
				command.slice(1),
				{ cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024, env: agentSafeEnv() },
				(error, stdout, stderr) => {
					const timedOut = error !== null && "killed" in error && error.killed === true;
					const code = timedOut ? 124 : typeof error?.code === "number" ? error.code : error ? 1 : 0;
					resolve({ code, output: formatCommandOutput(`${stdout}\n${stderr}`.trim(), timedOut, 1500, timeoutMs) });
				},
			);
		});
}

/** Container adapter: raw argv through `docker exec`, optionally in a subdirectory of `/work`. */
export function containerCommandRunner(run: ContainerRun, cwd?: string): CommandRunner {
	return async (command, timeoutMs) => {
		const result: ContainerRunResult = await run(command, { timeoutMs, maxBytes: 8 * 1024 * 1024, cwd });
		const combined = `${result.stdout.toString("utf8")}\n${result.stderr}`.trim();
		return { code: result.exitCode, output: formatCommandOutput(combined, result.timedOut === true, 1500, timeoutMs) };
	};
}
