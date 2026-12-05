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

/** Where the run's worktree is mounted inside the container. */
const WORK_MOUNT = "/work";
/** Keep-alive loop: `docker run -d` needs a long-lived foreground process. */
const KEEP_ALIVE = "while :; do sleep 3600; done";
/** A command must not run longer than this inside the container. */
const MAX_EXEC_MS = 10 * 60 * 1000;

/** Child-process surface used by the executor; injectable for tests. */
export type SpawnFn = typeof spawn;

export interface RunningContainer {
	containerId: string;
	/** BashOperations-compatible executor routed into the container. */
	exec: BashOperations["exec"];
	stop: () => Promise<void>;
}

/** `docker run` arguments that start one long-lived run container. Pure; testable. */
export function dockerRunArgs(image: string, name: string, worktree: string): string[] {
	return ["run", "-d", "--rm", "--name", name, "--workdir", WORK_MOUNT, "-v", `${worktree}:${WORK_MOUNT}`, image, "sh", "-c", KEEP_ALIVE];
}

/** `docker exec` arguments for one command: fresh shell at the mount, env inline. Pure; testable. */
export function dockerExecArgs(containerId: string, command: string, env: NodeJS.ProcessEnv | undefined): string[] {
	const args = ["exec", "--workdir", WORK_MOUNT];
	for (const [key, value] of Object.entries(env ?? {})) {
		if (value !== undefined && value !== "") args.push("-e", `${key}=${value}`);
	}
	return [...args, containerId, "sh", "-c", command];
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
export function createContainerExec(containerId: string, spawnFn: SpawnFn = spawn): BashOperations["exec"] {
	return (command, _cwd, options) =>
		new Promise((resolve, reject) => {
			const child = spawnFn("docker", dockerExecArgs(containerId, command, options.env), { stdio: ["ignore", "pipe", "pipe"] });
			let settled = false;
			let timedOut = false;
			const done = (exitCode: number | null) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve({ exitCode });
			};
			// A hung container command must not eat the worker's wall clock.
			const timer = setTimeout(() => {
				timedOut = true;
				child.kill();
			}, options.timeout ?? MAX_EXEC_MS);
			child.stdout?.on("data", (data: Buffer) => options.onData(data));
			child.stderr?.on("data", (data: Buffer) => options.onData(data));
			child.on("error", (error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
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
				options.signal.addEventListener("abort", () => child.kill(), { once: true });
			}
		});
}

/**
 * Start one container for a run: image + worktree mount + keep-alive. Best-
 * effort `safe.directory` fix so git trusts the mounted (different-uid) repo.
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
	const containerId = await capture(dockerRunArgs(options.image, options.name, options.worktree));
	if (!containerId) throw new Error(`docker run produced no container id for ${options.image}`);
	try {
		await capture(["exec", containerId, "sh", "-c", "git config --global --add safe.directory /work"]);
	} catch {
		// Images without git are fine; the fix is best-effort.
	}
	return {
		containerId,
		exec: createContainerExec(containerId, options.spawnFn),
		stop: async () => {
			await capture(["rm", "-f", options.name]).catch(() => undefined);
		},
	};
}
