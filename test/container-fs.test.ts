/**
 * Container file-tool tests with a fake argv runner: path translation,
 * operation command shapes, and the in-container grep tool's parsing and
 * limits. The real-docker roundtrip lives in container.test.ts.
 */

import { describe, expect, it } from "vitest";
import type { ContainerRunOptions, ContainerRunResult } from "../src/container.ts";
import type { ContainerFsSurface } from "../src/container-fs.ts";
import { createContainerEditOperations, createContainerGrepTool, createContainerReadOperations, createContainerWriteOperations, toContainerPath } from "../src/container-fs.ts";

const WORKTREE = "/w/run-1";

// The tool context is unused by the container grep tool; the SDK requires one.
const ctx = {} as never;

/** A fake runner that records commands and replays scripted results. */
function fakeSurface(script: Array<Partial<ContainerRunResult> | ((command: string[]) => Partial<ContainerRunResult>)> = []) {
	const calls: Array<{ command: string[]; options?: ContainerRunOptions }> = [];
	const surface: ContainerFsSurface & { calls: typeof calls } = {
		calls,
		searchTool: "grep",
		run: async (command: string[], options?: ContainerRunOptions) => {
			calls.push({ command, options });
			const next = script[calls.length - 1];
			const partial = typeof next === "function" ? next(command) : next;
			return { exitCode: 0, stdout: Buffer.alloc(0), stderr: "", ...partial };
		},
	};
	return surface;
}

describe("toContainerPath", () => {
	it("maps worktree-relative paths onto the /work mount", () => {
		expect(toContainerPath("/home/u/work/run-1", "/home/u/work/run-1/src/a.ts")).toBe("/work/src/a.ts");
		expect(toContainerPath("/home/u/work/run-1", "/home/u/work/run-1")).toBe("/work");
	});

	it("normalizes windows separators and redundant segments", () => {
		expect(toContainerPath("D:\\w\\run-1", "D:\\w\\run-1\\src\\..\\b.ts")).toBe("/work/b.ts");
	});

	it("rejects paths outside the worktree", () => {
		expect(() => toContainerPath("/w/run-1", "/etc/passwd")).toThrow("outside the run's worktree");
		expect(() => toContainerPath("/w/run-1", "/w/run-1/../other/x.ts")).toThrow("outside the run's worktree");
	});
});

describe("file operations", () => {
	it("reads files with cat and checks access with a positional-arg shell test", async () => {
		const surface = fakeSurface([{ stdout: Buffer.from("hello") }]);
		const ops = createContainerReadOperations(surface, "/w/run-1");

		const bytes = await ops.readFile("/w/run-1/src/a.ts");
		expect(bytes.toString()).toBe("hello");
		expect(surface.calls[0].command).toEqual(["cat", "/work/src/a.ts"]);

		await ops.access?.("/w/run-1/src/a.ts");
		const access = surface.calls[1].command;
		expect(access[0]).toBe("sh");
		expect(access.slice(4)).toEqual(["/work/src/a.ts"]);
		expect(access[2]).toBe('[ -r "$1" ]');
	});

	it("throws with the container stderr when a read fails", async () => {
		const surface = fakeSurface([{ exitCode: 1, stderr: "cat: no such file" }]);
		const ops = createContainerReadOperations(surface, "/w/run-1");
		await expect(ops.readFile("/w/run-1/gone.ts")).rejects.toThrow("cat: no such file");
	});

	it("writes via stdin-piped cat and creates directories with mkdir -p", async () => {
		const surface = fakeSurface();
		const edit = createContainerEditOperations(surface, "/w/run-1");
		await edit.writeFile("/w/run-1/src/a.ts", "new content");
		expect(surface.calls[0].command.slice(0, 4)).toEqual(["sh", "-c", 'cat > "$1"', "sh"]);
		expect(surface.calls[0].command.at(-1)).toBe("/work/src/a.ts");
		expect(surface.calls[0].options?.input).toBe("new content");

		const write = createContainerWriteOperations(surface, "/w/run-1");
		await write.mkdir("/w/run-1/new/dir");
		expect(surface.calls[1].command[2]).toBe('mkdir -p "$1"');
		expect(surface.calls[1].command.at(-1)).toBe("/work/new/dir");
	});

	it("edit access requires read and write permission", async () => {
		const surface = fakeSurface();
		const edit = createContainerEditOperations(surface, "/w/run-1");
		await edit.access("/w/run-1/src/a.ts");
		expect(surface.calls[0].command[2]).toBe('[ -r "$1" ] && [ -w "$1" ]');
	});
});

describe("container grep tool", () => {
	it("uses grep with raw argv and formats match lines relative to the search path", async () => {
		const surface = fakeSurface([{ stdout: Buffer.from("dir") }, { stdout: Buffer.from("/work/src/a.ts:1:alpha\n/work/src/b.ts:5:beta\n") }]);
		const tool = createContainerGrepTool(surface, WORKTREE);

		const result = await tool.execute("t1", { pattern: "alpha" }, undefined, undefined, ctx);
		const text = (result.content as Array<{ type: string; text: string }>).at(0)?.text ?? "";
		expect(text).toContain("src/a.ts:1: alpha");
		expect(text).toContain("src/b.ts:5: beta");

		// The search runs inside the container, pattern as argv — never a shell.
		const search = surface.calls[1].command;
		expect(search.slice(0, 4)).toEqual(["grep", "-r", "-n", "-e"]);
		expect(search.at(-2)).toBe("alpha");
		expect(search.at(-1)).toBe("/work");
	});

	it("uses rg when the image ships it, passing flags from the parameters", async () => {
		const surface = fakeSurface([{ stdout: Buffer.from("dir") }, { stdout: Buffer.from("/work/a.ts:2:Foo bar\n") }]);
		surface.searchTool = "rg";
		const tool = createContainerGrepTool(surface, WORKTREE);

		await tool.execute("t1", { pattern: "foo", ignoreCase: true, literal: true, glob: "*.ts", context: 2, limit: 5 }, undefined, undefined, ctx);
		const search = surface.calls[1].command;
		expect(search.slice(0, 5)).toEqual(["rg", "--no-config", "--line-number", "--color=never", "--hidden"]);
		expect(search).toContain("--ignore-case");
		expect(search).toContain("--fixed-strings");
		expect(search.slice(search.indexOf("--glob"), search.indexOf("--glob") + 2)).toEqual(["--glob", "*.ts"]);
		expect(search).toContain("-C");
		expect(search.at(-2)).toBe("foo");
	});

	it("reports no matches for the exit-1 convention and throws for exit 2", async () => {
		const empty = fakeSurface([{ stdout: Buffer.from("dir") }, { exitCode: 1 }]);
		const emptyTool = createContainerGrepTool(empty, WORKTREE);
		const emptyResult = await emptyTool.execute("t1", { pattern: "x" }, undefined, undefined, ctx);
		expect((emptyResult.content as Array<{ text: string }>).at(0)?.text).toBe("No matches found");

		const broken = fakeSurface([{ stdout: Buffer.from("dir") }, { exitCode: 2, stderr: "unmatched (" }]);
		const brokenTool = createContainerGrepTool(broken, WORKTREE);
		await expect(brokenTool.execute("t1", { pattern: "(" }, undefined, undefined, ctx)).rejects.toThrow("unmatched (");
	});

	it("caps matches at the limit and appends the built-in grep's notice", async () => {
		const stdout = Buffer.from(`${Array.from({ length: 5 }, (_, i) => `/work/f.ts:${i + 1}:line ${i + 1}`).join("\n")}\n`);
		const surface = fakeSurface([{ stdout: Buffer.from("dir") }, { stdout }]);
		const tool = createContainerGrepTool(surface, WORKTREE);

		const result = await tool.execute("t1", { pattern: "line", limit: 2 }, undefined, undefined, ctx);
		const text = (result.content as Array<{ text: string }>).at(0)?.text ?? "";
		expect(text.split("\n").filter((line) => line.includes("f.ts:")).length).toBe(2);
		expect(text).toContain("2 matches limit reached");
		expect(result.details).toMatchObject({ matchLimitReached: 2 });
	});

	it("renders context lines with the dash separator format", async () => {
		const surface = fakeSurface([
			{ stdout: Buffer.from("dir") },
			{ stdout: Buffer.from("/work/a.ts:2-match before\n/work/a.ts:3:the match\n") },
		]);
		const tool = createContainerGrepTool(surface, WORKTREE);
		const result = await tool.execute("t1", { pattern: "the match", context: 1 }, undefined, undefined, ctx);
		const text = (result.content as Array<{ text: string }>).at(0)?.text ?? "";
		expect(text).toContain("a.ts-2- match before");
		expect(text).toContain("a.ts:3: the match");
	});

	it("aborts before running when the signal is already fired", async () => {
		const surface = fakeSurface();
		const tool = createContainerGrepTool(surface, WORKTREE);
		const controller = new AbortController();
		controller.abort();
		await expect(tool.execute("t1", { pattern: "x" }, controller.signal, undefined, ctx)).rejects.toThrow("Operation aborted");
		expect(surface.calls.length).toBe(0);
	});

	it("rejects search paths outside the worktree", async () => {
		const surface = fakeSurface();
		const tool = createContainerGrepTool(surface, WORKTREE);
		await expect(tool.execute("t1", { pattern: "x", path: "../../etc" }, undefined, undefined, ctx)).rejects.toThrow("outside the run's worktree");
		expect(surface.calls.length).toBe(0);
	});
});

describe("image sniffing", () => {
	it("detects png magic bytes through the read operations", async () => {
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
		const surface = fakeSurface([{ stdout: png }]);
		const ops = createContainerReadOperations(surface, WORKTREE);
		await expect(ops.detectImageMimeType?.("/w/run-1/img.png")).resolves.toBe("image/png");

		const text = fakeSurface([{ stdout: Buffer.from("just text") }]);
		const textOps = createContainerReadOperations(text, WORKTREE);
		await expect(textOps.detectImageMimeType?.("/w/run-1/a.ts")).resolves.toBeNull();
	});
});

describe("violation guard", () => {
	it("never lets tool arguments interpolate into a shell string", async () => {
		const surface = fakeSurface([{ stdout: Buffer.from("dir") }, { stdout: Buffer.alloc(0) }]);
		const tool = createContainerGrepTool(surface, WORKTREE);
		await tool.execute("t1", { pattern: "x'; rm -rf /; echo '" }, undefined, undefined, ctx);
		const search = surface.calls[1].command;
		// The hostile pattern rides as a plain argv element after `--`.
		expect(search.at(-2)).toBe("x'; rm -rf /; echo '");
		expect(search).not.toContain("rm -rf");
	});
});
