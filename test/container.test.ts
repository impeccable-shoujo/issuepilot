/**
 * Container isolation tests. Unit tests use fake docker subprocesses; the
 * integration test drives real Docker (busybox) and is gated behind
 * ISSUEPILOT_DOCKER_TESTS=1 so environments without Docker skip it.
 */

import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createContainerExec, dockerExecArgs, dockerRunArgs, startContainer } from "../src/container.ts";

describe("docker argument builders", () => {
	it("builds run args with name, worktree mount, workdir, and keep-alive", () => {
		const args = dockerRunArgs("node:24-slim", "issuepilot-run-1", "D:\\proj\\work\\run-1");
		expect(args.slice(0, 6)).toEqual(["run", "-d", "--rm", "--name", "issuepilot-run-1", "--workdir"]);
		expect(args).toContain("-v");
		expect(args).toContain("D:\\proj\\work\\run-1:/work");
		expect(args.at(-4)).toBe("node:24-slim");
		expect(args.at(-3)).toBe("sh");
		expect(args.at(-1)).toContain("sleep");
	});

	it("builds exec args at the mount point with env inline, skipping empty values", () => {
		const args = dockerExecArgs("cid123", "npm test", { PI_SESSION: "abc", EMPTY: "", UNDEF: undefined, PATH: "C:\\x" });
		expect(args.slice(0, 3)).toEqual(["exec", "--workdir", "/work"]);
		expect(args).toContain("PI_SESSION=abc");
		expect(args).toContain("PATH=C:\\x");
		expect(args.filter((arg) => arg === "-e").length).toBe(2);
		const id = args.indexOf("cid123");
		expect(id).toBeGreaterThan(0);
		expect(args.slice(id + 1)).toEqual(["sh", "-c", "npm test"]);
	});

	it("builds exec args without env flags when env is empty", () => {
		expect(dockerExecArgs("cid123", "ls", {})).toEqual(["exec", "--workdir", "/work", "cid123", "sh", "-c", "ls"]);
	});
});

/** A fake docker exec child: manual data/close control, kill tracking. */
function fakeChild() {
	const child = new EventEmitter() as ChildProcess & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	const state = { killed: false };
	child.kill = () => {
		state.killed = true;
	};
	return { child, state };
}

describe("createContainerExec", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("streams stdout and stderr into onData and resolves the exit code", async () => {
		const { child } = fakeChild();
		const spawnFn = vi.fn(() => child);
		const chunks: string[] = [];
		const promise = createContainerExec("cid123", spawnFn)("npm test", "/work", {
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
		const promise = createContainerExec("cid123", () => child)("hang", "/work", {
			onData: () => undefined,
			timeout: 1000,
		});
		vi.advanceTimersByTime(1001);
		child.emit("close", null);
		const result = await promise;
		expect(state.killed).toBe(true);
		expect(result.exitCode).toBe(143);
	});

	it("kills the child when the abort signal fires", async () => {
		const { child, state } = fakeChild();
		const controller = new AbortController();
		const promise = createContainerExec("cid123", () => child)("long", "/work", {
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

describe("startContainer (unit, fake docker capture)", () => {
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
			spawnFn: () => child,
		});
		expect(container.containerId).toBe("cid123");
		expect(captures[0]).toEqual(dockerRunArgs("node:24-slim", "issuepilot-run-1", "D:\\proj\\work\\run-1"));
		expect(captures[1]?.join(" ")).toContain("safe.directory");
		await container.stop();
		expect(captures.at(-1)).toEqual(["rm", "-f", "issuepilot-run-1"]);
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
});
