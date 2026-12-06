/**
 * Per-task container isolation. When `ISSUEPILOT_EXEC_IMAGE` is set, every run
 * starts a dedicated Docker container with the worktree mounted at `/work`, and
 * the agent's bash tool executes there via `docker exec`. The safety gate stays
 * on as a second layer, but the container is the hard boundary: a `git push` —
 * or anything the gate's string matching misses — runs inside the container
 * with no access to the host beyond the mounted worktree.
 *
 * Image requirements: POSIX shell, git, and the repo's own runtime
 * dependencies (node, python, ...). The container has open network access by
 * default; restrict it with a custom `--network` setup if the repo needs none.
 */

import { execFile, spawn } from "node:child_process";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { agentSafeEnv } from "./config.ts";

/** Where the run's worktree is mounted inside the container. */
const WORK_MOUNT = "/work";
/** Keep-alive loop: `docker run -d` needs a long-lived foreground process. */
const KEEP_ALIVE = "while :; do sleep 3600; done";
/** A command must not run longer than this inside the container. */
const MAX_EXEC_MS = 10 * 60 * 1000;
/** A captured command (file ops, search) defaults to this output cap. */
export const DEFAULT_RUN_MAX_BYTES = 8 * 1024 * 1024;
/** Default wall clock for one captured command; callers with long jobs pass their own. */
const DEFAULT_RUN_TIMEOUT_MS = 60_000;

/** Child-process surface used by the executor; injectable for tests. */
export type SpawnFn = typeof spawn;

/** Hooks the owner adds so a killed `docker exec` cannot leave work running in the container. */
export interface ContainerTermination {
	/** Called when the docker CLI child is killed; the owner force-removes the container. */
	onTerminate?: () => void;
	/** True once terminated: later commands must be refused instead of mutating the worktree. */
	isInvalid?: () => boolean;
}

export interface ContainerRunOptions {
	/** Absolute container working directory (defaults to the /work mount). */
	cwd?: string;
	/** Wall-clock cap; the child is killed and the exit code is 124 when hit. */
	timeoutMs?: number;
	/** Text piped into the command's stdin (closed after writing). */
	input?: string;
	/** Stop collecting stdout beyond this many bytes; execution continues. */
	maxBytes?: number;
	/** Aborting kills the child and resolves with code 143. */
	signal?: AbortSignal;
}

export interface ContainerRunResult {
	exitCode: number;
	/** stdout bytes up to `maxBytes`; binary-safe for `cat`-style file reads. */
	stdout: Buffer;
	stderr: string;
	/** The byte cap cut stdout short; there was more output than reported. */
	truncated?: boolean;
	/** The wall-clock cap killed the command before it finished. */
	timedOut?: boolean;
}

/**
 * Run one command as raw argv inside the container and capture its output.
 * No shell is involved unless the command itself is `sh -c ...`, so paths and
 * patterns arrive verbatim; stdin carries content, never argv.
 */
export type ContainerRun = (command: string[], options?: ContainerRunOptions) => Promise<ContainerRunResult>;

export interface RunningContainer {
	containerId: string;
	/** BashOperations-compatible executor routed into the container. */
	exec: BashOperations["exec"];
	/** Captured argv runner for file operations and search. */
	run: ContainerRun;
	/** Best search binary inside the image: rg (preferred) or grep fallback. */
	searchTool: "rg" | "grep";
	stop: () => Promise<void>;
}

/** `docker run` arguments that start one long-lived run container. Pure; testable. */
export function dockerRunArgs(image: string, name: string, worktree: string): string[] {
	const args = [
		"run",
		"-d",
		"--rm",
		"--name",
		name,
		"--workdir",
		WORK_MOUNT,
		// The container executes untrusted repo content: drop capabilities, block
		// privilege escalation, and bound process/memory use.
		"--init",
		"--cap-drop",
		"ALL",
		"--security-opt",
		"no-new-privileges",
		"--pids-limit",
		"1024",
		"--memory",
		"4g",
	];
	// Match the host uid/gid so files written by the agent into the mounted
	// worktree stay removable by the worker. Windows has no getuid.
	const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
	const gid = typeof process.getgid === "function" ? process.getgid() : undefined;
	if (uid !== undefined && gid !== undefined) {
		// An arbitrary uid often has no writable home in the image; /tmp keeps
		// npm/git caches working without granting capabilities.
		args.push("--user", `${uid}:${gid}`, "-e", "HOME=/tmp");
	}
	args.push("-v", `${worktree}:${WORK_MOUNT}`, image, "sh", "-c", KEEP_ALIVE);
	return args;
}

/**
 * Environment variables safe to hand to an untrusted container command: only
 * the PI_* session metadata. Host PATH/HOME and everything else would shadow
 * the image's own values (and break a Linux container on a Windows host).
 */
function containerEnv(env: NodeJS.ProcessEnv | undefined): Record<string, string> {
	const safe = agentSafeEnv(env ?? {});
	const allowed: Record<string, string> = {};
	for (const [key, value] of Object.entries(safe)) {
		if (value !== "" && key.startsWith("PI_")) allowed[key] = value;
	}
	return allowed;
}

/** `docker exec` arguments for one command: fresh shell at the mount, env inline. Pure; testable. */
export function dockerExecArgs(containerId: string, command: string, env: NodeJS.ProcessEnv | undefined): string[] {
	const args = ["exec", "--workdir", WORK_MOUNT];
	for (const [key, value] of Object.entries(containerEnv(env))) {
		args.push("-e", `${key}=${value}`);
	}
	return [...args, containerId, "sh", "-c", command];
}

/**
 * `docker exec` arguments for one raw-argv command: no shell wrapping, env
 * inline. Pure; testable. Anything passed here reaches the container process
 * exactly as given, so this builder is only used for worker-controlled argv.
 * `interactive` attaches the caller's stdin (-i) so stdin-piped writes land.
 */
export function dockerArgvExecArgs(
	containerId: string,
	command: string[],
	env: NodeJS.ProcessEnv | undefined,
	interactive = false,
	cwd = WORK_MOUNT,
): string[] {
	const args = ["exec", ...(interactive ? ["-i"] : []), "--workdir", cwd];
	for (const [key, value] of Object.entries(containerEnv(env))) {
		args.push("-e", `${key}=${value}`);
	}
	return [...args, containerId, ...command];
}

/** Spawn `docker` and collect stdout; rejects on non-zero exit. */
function dockerCapture(args: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile("docker", args, { maxBuffer: 1024 * 1024 }, (error, stdout) => {
			if (error) reject(new Error(`docker ${args.join(" ")}: ${error.message}`));
			else resolve(stdout.toString().trim());
		});
	});
}

/** Build the BashOperations executor for one running container. */
export function createContainerExec(
	containerId: string,
	spawnFn: SpawnFn = spawn,
	termination?: ContainerTermination,
): BashOperations["exec"] {
	return (command, _cwd, options) =>
		new Promise((resolve, reject) => {
			if (termination?.isInvalid?.()) {
				reject(new Error("container was terminated after a previous timeout"));
				return;
			}
			const child = spawnFn("docker", dockerExecArgs(containerId, command, options.env), { stdio: ["ignore", "pipe", "pipe"] });
			const kill = () => {
				child.kill();
				termination?.onTerminate?.();
			};
			let settled = false;
			let timedOut = false;
			const done = (exitCode: number | null) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (options.signal) options.signal.removeEventListener("abort", kill);
				resolve({ exitCode });
			};
			// A hung container command must not eat the worker's wall clock.
			const timer = setTimeout(() => {
				timedOut = true;
				kill();
			}, options.timeout ?? MAX_EXEC_MS);
			child.stdout?.on("data", (data: Buffer) => options.onData(data));
			child.stderr?.on("data", (data: Buffer) => options.onData(data));
			child.on("error", (error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (options.signal) options.signal.removeEventListener("abort", kill);
				reject(error);
			});
			child.on("close", (code) => {
				if (settled) return;
				// pi treats a null exit code as a failed command; killed children
				// (timeout or abort) map to 143 so the output still reads as a
				// terminated run, not a crash.
				done(timedOut || code === null ? 143 : code);
			});
			if (options.signal) {
				options.signal.addEventListener("abort", kill, { once: true });
			}
		});
}

/** Build the captured argv runner for one running container. */
export function createContainerRun(containerId: string, spawnFn: SpawnFn = spawn, termination?: ContainerTermination): ContainerRun {
	return (command, options = {}) =>
		new Promise<ContainerRunResult>((resolve, reject) => {
			if (termination?.isInvalid?.()) {
				resolve({
					exitCode: 124,
					stdout: Buffer.alloc(0),
					stderr: "container was terminated after a previous timeout",
				});
				return;
			}
			const maxBytes = options.maxBytes ?? DEFAULT_RUN_MAX_BYTES;
			const interactive = options.input !== undefined;
			const child = spawnFn("docker", dockerArgvExecArgs(containerId, command, undefined, interactive, options.cwd), {
				stdio: interactive ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
			});
			const kill = () => {
				child.kill();
				termination?.onTerminate?.();
			};
			let settled = false;
			let timedOut = false;
			let truncated = false;
			let bytes = 0;
			const stdout: Buffer[] = [];
			let stderr = "";
			let abortListener: (() => void) | undefined;
			const finish = (exitCode: number) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (abortListener) options.signal?.removeEventListener("abort", abortListener);
				resolve({
					exitCode,
					stdout: Buffer.concat(stdout),
					stderr,
					...(truncated ? { truncated: true } : {}),
					...(timedOut ? { timedOut: true } : {}),
				});
			};
			const timer = setTimeout(() => {
				timedOut = true;
				kill();
			}, options.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS);
			if (options.signal) {
				abortListener = () => {
					timedOut = false;
					kill();
				};
				options.signal.addEventListener("abort", abortListener, { once: true });
			}
			if (options.input !== undefined) {
				child.stdin?.end(options.input);
				child.stdin?.on("error", () => undefined);
			}
			child.stdout?.on("data", (data: Buffer) => {
				if (bytes >= maxBytes) {
					truncated = true;
					return;
				}
				bytes += data.length;
				stdout.push(data);
			});
			child.stderr?.on("data", (data: Buffer) => {
				if (stderr.length < 64 * 1024) stderr += data.toString("utf8");
			});
			child.on("error", (error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (abortListener) options.signal?.removeEventListener("abort", abortListener);
				reject(error);
			});
			child.on("close", (code) => {
				if (settled) return;
				// Timeout kills map to 124 to match the host runners' timeout
				// convention; other null codes (abort, signals) map to 143.
				finish(timedOut ? 124 : code === null ? 143 : code);
			});
		});
}

/**
 * Start one container for a run: image + worktree mount + keep-alive. Best-
 * effort `safe.directory` fix so git trusts the mounted (different-uid) repo,
 * and a best-effort probe for ripgrep so the search tool knows whether the
 * image's grep is `rg` or plain `grep`.
 */
export async function startContainer(options: {
	image: string;
	name: string;
	worktree: string;
	spawnFn?: SpawnFn;
	/** Docker capture function; injectable so tests run without docker. */
	capture?: (args: string[]) => Promise<string>;
}): Promise<RunningContainer> {
	const capture = options.capture ?? dockerCapture;
	const spawnFn = options.spawnFn;
	const containerId = await capture(dockerRunArgs(options.image, options.name, options.worktree));
	if (!containerId) throw new Error(`docker run produced no container id for ${options.image}`);
	let terminated = false;
	const terminate = () => {
		if (terminated) return;
		terminated = true;
		// Killing `docker exec` leaves the exec process running inside the
		// container with the worktree mounted. Force-remove the container so
		// no orphan keeps writing after the worker moved on.
		void capture(["rm", "-f", options.name]).catch(() => undefined);
	};
	const termination: ContainerTermination = { onTerminate: terminate, isInvalid: () => terminated };
	const run = createContainerRun(containerId, spawnFn, termination);
	try {
		await capture(["exec", containerId, "sh", "-c", "git config --global --add safe.directory /work"]);
	} catch {
		// Images without git are fine; the fix is best-effort.
	}
	let searchTool: "rg" | "grep" = "grep";
	try {
		const probe = await capture(["exec", containerId, "sh", "-c", "command -v rg >/dev/null 2>&1 && echo yes || echo no"]);
		if (probe === "yes") searchTool = "rg";
	} catch {
		// Probe failure falls back to grep.
	}
	return {
		containerId,
		exec: createContainerExec(containerId, spawnFn, termination),
		run,
		searchTool,
		stop: async () => {
			terminated = true;
			await capture(["rm", "-f", options.name]).catch(() => undefined);
		},
	};
}
