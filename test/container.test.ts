/**
 * Container isolation tests. Unit tests use fake docker subprocesses; the
 * integration test drives real Docker (busybox) and is gated behind
 * ISSUEPILOT_DOCKER_TESTS=1 so environments without Docker skip it.
 */

import { EventEmitter } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostCommandRunner } from "../src/command-run.ts";
import {
	createContainerExec,
	createContainerRun,
	dockerArgvExecArgs,
	dockerExecArgs,
	dockerRunArgs,
	type SpawnFn,
	startContainer,
} from "../src/container.ts";
import { createContainerFileTools } from "../src/container-fs.ts";

describe("docker argument builders", () => {
	it("builds run args with name, worktree mount, workdir, and keep-alive", () => {
		const args = dockerRunArgs("node:24-slim", "issuepilot-run-1", "D:\\proj\\work\\run-1");
		expect(args.slice(0, 6)).toEqual(["run", "-d", "--rm", "--name", "issuepilot-run-1", "--workdir"]);
		expect(args).toContain("-v");
		expect(args).toContain("D:\\proj\\work\\run-1:/work");
		expect(args).toContain("--cap-drop");
		expect(args).toContain("no-new-privileges");
		expect(args).toContain("--pids-limit");
		expect(args).toContain("--memory");
		expect(args.at(-4)).toBe("node:24-slim");
		expect(args.at(-3)).toBe("sh");
		expect(args.at(-1)).toContain("sleep");
	});

	it("builds exec args at the mount point with env inline, skipping empty values", () => {
		const args = dockerExecArgs("cid123", "npm test", { PI_SESSION: "abc", EMPTY: "", UNDEF: undefined, PATH: "C:\\x" });
		expect(args.slice(0, 3)).toEqual(["exec", "--workdir", "/work"]);
		expect(args).toContain("PI_SESSION=abc");
		// Host PATH/HOME are not forwarded: they would shadow the image's values.
		expect(args).not.toContain("PATH=C:\\x");
		expect(args.filter((arg) => arg === "-e").length).toBe(1);
		const id = args.indexOf("cid123");
		expect(id).toBeGreaterThan(0);
		expect(args.slice(id + 1)).toEqual(["sh", "-c", "npm test"]);
	});

	it("does not put worker secrets into bash exec argv", () => {
		const args = dockerExecArgs("cid123", "env", {
			PATH: "/usr/bin",
			ISSUEPILOT_WEBHOOK_SECRET: "hook-secret",
			GITHUB_TOKEN: "worker-token",
			ISSUEPILOT_API_KEY: "model-key",
		});
		// Only PI_* keys are forwarded, and secrets are filtered before that.
		expect(args.filter((arg) => arg === "-e")).toHaveLength(0);
		expect(args.join(" ")).not.toContain("PATH=/usr/bin");
		expect(args.join(" ")).not.toContain("hook-secret");
		expect(args.join(" ")).not.toContain("worker-token");
		expect(args.join(" ")).not.toContain("model-key");
	});

	it("does not put worker secrets into raw argv exec", () => {
		const args = dockerArgvExecArgs("cid123", ["sh", "-c", "env"], { ISSUEPILOT_WEBHOOK_SECRET: "hook-secret", HOME: "/root" });
		expect(args).not.toContain("HOME=/root");
		expect(args).not.toContain("ISSUEPILOT_WEBHOOK_SECRET=hook-secret");
	});

	it("builds exec args without env flags when env is empty", () => {
		expect(dockerExecArgs("cid123", "ls", {})).toEqual(["exec", "--workdir", "/work", "cid123", "sh", "-c", "ls"]);
	});

	it("builds argv exec args without a shell wrapper", () => {
		expect(dockerArgvExecArgs("cid123", ["node", "script.cjs", "--flag"], undefined)).toEqual([
			"exec",
			"--workdir",
			"/work",
			"cid123",
			"node",
			"script.cjs",
			"--flag",
		]);
		// stdin-fed writes attach the caller's stdin.
		expect(dockerArgvExecArgs("cid123", ["sh", "-c", 'cat > "$1"'], undefined, true).slice(0, 3)).toEqual(["exec", "-i", "--workdir"]);
		// Evidence snapshots run in a subdirectory of the mount.
		expect(dockerArgvExecArgs("cid123", ["node"], undefined, false, "/work/fix")).toEqual([
			"exec",
			"--workdir",
			"/work/fix",
			"cid123",
			"node",
		]);
	});
});

type FakeChild = EventEmitter & {
	stdout: EventEmitter;
	stderr: EventEmitter;
	stdin?: EventEmitter & { write: (data: string) => void; end: (data?: string) => void };
	kill: () => boolean;
	stdinWritings?: string[];
};

/** A fake docker exec child: manual data/close control, kill tracking. */
function fakeChild(withStdin = false) {
	const child = new EventEmitter() as unknown as FakeChild;
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	if (withStdin) {
		const written: string[] = [];
		const stdin = new EventEmitter() as EventEmitter & { write: (data: string) => void; end: (data?: string) => void };
		stdin.write = (data: string) => {
			written.push(data);
		};
		stdin.end = (data?: string) => {
			if (data !== undefined) stdin.write(data);
			stdin.emit("end");
		};
		child.stdinWritings = written;
		child.stdin = stdin;
	}
	const state = { killed: false };
	child.kill = () => {
		state.killed = true;
		return true;
	};
	return { child, state };
}

/** The production SpawnFn expects a real ChildProcess; the fake is structurally close. */
function asSpawnFn(fn: (...args: never[]) => FakeChild): SpawnFn {
	return fn as unknown as SpawnFn;
}

describe("createContainerRun", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("spawns raw argv docker exec and captures stdout and stderr", async () => {
		const { child } = fakeChild();
		const spawnFn = vi.fn((_command: string, _args?: readonly string[]) => child);
		const run = createContainerRun("cid123", asSpawnFn(spawnFn));
		const promise = run(["node", "script.cjs", "--flag"]);
		child.stdout.emit("data", Buffer.from("out"));
		child.stderr.emit("data", Buffer.from("err"));
		child.emit("close", 0);
		const result = await promise;
		expect(result.exitCode).toBe(0);
		expect(result.stdout.toString()).toBe("out");
		expect(result.stderr).toBe("err");
		expect(result.timedOut).toBeUndefined();
		expect(spawnFn.mock.calls[0][0]).toBe("docker");
		expect(spawnFn.mock.calls[0][1]).toEqual(["exec", "--workdir", "/work", "cid123", "node", "script.cjs", "--flag"]);
	});

	it("pipes input through stdin and ends it", async () => {
		const { child } = fakeChild(true);
		const run = createContainerRun("cid123", asSpawnFn(() => child));
		const promise = run(["sh", "-c", 'cat > "$1"', "sh", "/work/f.ts"], { input: "content" });
		child.emit("close", 0);
		await promise;
		expect((child as unknown as { stdinWritings: string[] }).stdinWritings).toEqual(["content"]);
	});

	it("maps a timeout kill to exit code 124 with the timedOut flag", async () => {
		vi.useFakeTimers();
		const { child, state } = fakeChild();
		const run = createContainerRun("cid123", asSpawnFn(() => child));
		const promise = run(["hang"], { timeoutMs: 500 });
		vi.advanceTimersByTime(501);
		child.emit("close", null);
		const result = await promise;
		expect(state.killed).toBe(true);
		expect(result.exitCode).toBe(124);
		expect(result.timedOut).toBe(true);
	});

	it("notifies the owner on timeout and refuses commands after invalidation", async () => {
		vi.useFakeTimers();
		const { child, state } = fakeChild();
		const onTerminate = vi.fn();
		let invalid = false;
		const run = createContainerRun("cid123", asSpawnFn(() => child), { onTerminate, isInvalid: () => invalid });
		const promise = run(["hang"], { timeoutMs: 500 });
		vi.advanceTimersByTime(501);
		invalid = true;
		child.emit("close", null);
		expect((await promise).timedOut).toBe(true);
		expect(state.killed).toBe(true);
		expect(onTerminate).toHaveBeenCalledOnce();
		const refused = await run(["later"]);
		expect(refused.exitCode).toBe(124);
		expect(refused.stderr).toContain("terminated");
	});

	it("stops collecting stdout past the byte cap and flags truncation", async () => {
		const { child } = fakeChild();
		const run = createContainerRun("cid123", asSpawnFn(() => child));
		const promise = run(["cat", "big.bin"], { maxBytes: 5 });
		child.stdout.emit("data", Buffer.from("12345"));
		child.stdout.emit("data", Buffer.from("67890"));
		child.emit("close", 0);
		const result = await promise;
		expect(result.stdout.toString()).toBe("12345");
		expect(result.truncated).toBe(true);
		expect(result.exitCode).toBe(0);
	});

	it("kills the child when the abort signal fires", async () => {
		const { child, state } = fakeChild();
		const run = createContainerRun("cid123", asSpawnFn(() => child));
		const controller = new AbortController();
		const promise = run(["long"], { signal: controller.signal });
		controller.abort();
		child.emit("close", null);
		const result = await promise;
		expect(state.killed).toBe(true);
		expect(result.exitCode).toBe(143);
	});
});

describe("createContainerExec", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("streams stdout and stderr into onData and resolves the exit code", async () => {
		const { child } = fakeChild();
		const spawnFn = vi.fn((_command: string, _args?: readonly string[]) => child);
		const chunks: string[] = [];
		const promise = createContainerExec("cid123", asSpawnFn(spawnFn))("npm test", "/work", {
			onData: (data) => chunks.push(data.toString()),
		});
		child.stdout.emit("data", Buffer.from("out "));
		child.stderr.emit("data", Buffer.from("err"));
		child.emit("close", 0);
		const result = await promise;
		expect(chunks.join("")).toBe("out err");
		expect(result).toEqual({ exitCode: 0 });
		const spawnArgs = spawnFn.mock.calls[0][1] as string[];
		expect(spawnFn.mock.calls[0][0]).toBe("docker");
		expect(spawnArgs.indexOf("cid123")).toBeGreaterThan(0);
		expect(spawnArgs.at(-1)).toBe("npm test");
	});

	it("kills the child on timeout and reports a terminated exit code", async () => {
		vi.useFakeTimers();
		const { child, state } = fakeChild();
		const promise = createContainerExec("cid123", asSpawnFn(() => child))("hang", "/work", {
			onData: () => undefined,
			timeout: 1000,
		});
		vi.advanceTimersByTime(1001);
		child.emit("close", null);
		const result = await promise;
		expect(state.killed).toBe(true);
		expect(result.exitCode).toBe(143);
	});

	it("notifies the owner when a timed-out exec child is killed", async () => {
		vi.useFakeTimers();
		const { child } = fakeChild();
		const onTerminate = vi.fn();
		const promise = createContainerExec("cid123", asSpawnFn(() => child), { onTerminate })("hang", "/work", {
			onData: () => undefined,
			timeout: 1000,
		});
		vi.advanceTimersByTime(1001);
		child.emit("close", null);
		await promise;
		expect(onTerminate).toHaveBeenCalledOnce();
	});

	it("kills the child when the abort signal fires", async () => {
		const { child, state } = fakeChild();
		const controller = new AbortController();
		const promise = createContainerExec("cid123", asSpawnFn(() => child))("long", "/work", {
			onData: () => undefined,
			signal: controller.signal,
		});
		controller.abort();
		child.emit("close", null);
		const result = await promise;
		expect(state.killed).toBe(true);
		expect(result.exitCode).toBe(143);
	});
});

describe("host untrusted-code runner", () => {
	it("does not expose worker secrets to repro scripts", async () => {
		const previous = process.env.ISSUEPILOT_WEBHOOK_SECRET;
		process.env.ISSUEPILOT_WEBHOOK_SECRET = "hook-secret";
		try {
			const run = hostCommandRunner(process.cwd());
			const result = await run(
				[process.execPath, "-e", "process.stdout.write(process.env.ISSUEPILOT_WEBHOOK_SECRET || '')"],
				10_000,
			);
			expect(result.code).toBe(0);
			expect(result.output).toBe("");
		} finally {
			if (previous === undefined) delete process.env.ISSUEPILOT_WEBHOOK_SECRET;
			else process.env.ISSUEPILOT_WEBHOOK_SECRET = previous;
		}
	});
});

describe("startContainer (unit, fake docker capture)", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("starts, best-effort-fixes git trust, and stops by name", async () => {
		const captures: string[][] = [];
		const capture = async (args: string[]): Promise<string> => {
			captures.push(args);
			return args[0] === "run" ? "cid123" : "";
		};
		const { child } = fakeChild();
		const container = await startContainer({
			image: "node:24-slim",
			name: "issuepilot-run-1",
			worktree: "D:\\proj\\work\\run-1",
			capture,
			spawnFn: asSpawnFn(() => child),
		});
		expect(container.containerId).toBe("cid123");
		expect(captures[0]).toEqual(dockerRunArgs("node:24-slim", "issuepilot-run-1", "D:\\proj\\work\\run-1"));
		expect(captures[1]?.join(" ")).toContain("safe.directory");
		await container.stop();
		expect(captures.at(-1)).toEqual(["rm", "-f", "issuepilot-run-1"]);
	});

	it("force-removes the container on timeout and refuses later commands", async () => {
		vi.useFakeTimers();
		const captures: string[][] = [];
		const capture = async (args: string[]): Promise<string> => {
			captures.push(args);
			return args[0] === "run" ? "cid123" : "";
		};
		const { child } = fakeChild();
		const container = await startContainer({
			image: "node:24-slim",
			name: "issuepilot-timeout",
			worktree: "/worktree",
			capture,
			spawnFn: asSpawnFn(() => child),
		});
		const promise = container.run(["hang"], { timeoutMs: 100 });
		vi.advanceTimersByTime(101);
		child.emit("close", null);
		const result = await promise;
		expect(result.timedOut).toBe(true);
		expect(captures).toContainEqual(["rm", "-f", "issuepilot-timeout"]);
		const refused = await container.run(["later"]);
		expect(refused.exitCode).toBe(124);
		expect(refused.stderr).toContain("terminated");
		await expect(container.exec("echo later", "/work", { onData: () => undefined })).rejects.toThrow("terminated");
	});

	it("rejects when docker run produces no container id", async () => {
		await expect(
			startContainer({ image: "broken", name: "n", worktree: "w", capture: async () => "" }),
		).rejects.toThrow("no container id");
	});
});

describe("startContainer (integration, real docker)", { skip: process.env.ISSUEPILOT_DOCKER_TESTS !== "1" }, () => {
	it("executes a command inside a busybox container with the worktree mounted", async () => {
		const worktree = await mkdtemp(join(tmpdir(), "issuepilot-container-"));
		const container = await startContainer({
			image: "busybox",
			name: `issuepilot-test-${Date.now()}`,
			worktree,
		});
		try {
			const chunks: string[] = [];
			const result = await container.exec("echo hello && ls /work", "/work", { onData: (data) => chunks.push(data.toString()) });
			expect(result.exitCode).toBe(0);
			expect(chunks.join("")).toContain("hello");
		} finally {
			await container.stop();
		}
	});

	it("runs the file tools end to end inside the container", { timeout: 120_000 }, async () => {
		const worktree = await mkdtemp(join(tmpdir(), "issuepilot-fs-"));
		const container = await startContainer({
			image: "busybox",
			name: `issuepilot-fs-${Date.now()}`,
			worktree,
		});
		try {
			expect(container.searchTool).toBe("grep"); // busybox ships no ripgrep
			const { writeOperations, readOperations, editOperations, grepTool } = createContainerFileTools(container, worktree);

			// write + mkdir, then read back through the container boundary
			await writeOperations.mkdir(join(worktree, "src"));
			await writeOperations.writeFile(join(worktree, "src", "hello.ts"), "const x = 'alpha';\nconst y = 'beta';\n");
			const bytes = await readOperations.readFile(join(worktree, "src", "hello.ts"));
			expect(bytes.toString()).toContain("alpha");
			await readOperations.access(join(worktree, "src", "hello.ts"));

			// edit roundtrip: exact replacement applied inside the container
			const before = (await readOperations.readFile(join(worktree, "src", "hello.ts"))).toString();
			const after = before.replace("'alpha'", "'gamma'");
			await editOperations.writeFile(join(worktree, "src", "hello.ts"), after);
			await expect(readOperations.readFile(join(worktree, "src", "hello.ts"))).resolves.toEqual(Buffer.from(after));

			// grep finds the edited line; paths come back repo-relative
			const result = await grepTool.execute("t1", { pattern: "gamma" }, undefined, undefined, {} as never);
			const text = (result.content as Array<{ type: string; text: string }>).at(0)?.text ?? "";
			expect(text).toContain("src/hello.ts:1: const x = 'gamma';");

			// outside-the-worktree arguments are rejected before docker runs
			await expect(readOperations.readFile(join(worktree, "..", "elsewhere.txt"))).rejects.toThrow("outside the run's worktree");
		} finally {
			await container.stop();
		}
	});
});
