import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildSystemPrompt } from "../src/agent/prompt.ts";
import { resolveConfig } from "../src/config.ts";
import {
	type ContextFileResult,
	loadContextFile,
	logContextFileResult,
	renderContextBlock,
	resolveContextFileTarget,
} from "../src/context-file.ts";

let tempRoot: string;
let worktree: string;

beforeAll(async () => {
	tempRoot = await mkdtemp(join(tmpdir(), "issuepilot-context-"));
	worktree = join(tempRoot, "worktree");
	await mkdir(join(worktree, ".issuepilot"), { recursive: true });
	await writeFile(join(worktree, ".issuepilot", "context.md"), "# Project\n\nTests: npm test\n");
});

afterAll(async () => {
	await rm(tempRoot, { recursive: true, force: true });
});

const tracked = async () => true;

function captureLog(result: ContextFileResult): string[] {
	const lines: string[] = [];
	const original = console.error;
	console.error = (line: unknown) => lines.push(String(line));
	try {
		logContextFileResult(result);
	} finally {
		console.error = original;
	}
	return lines;
}

describe("context file target resolution", () => {
	it("accepts plain repo-relative paths", () => {
		const result = resolveContextFileTarget(worktree, ".issuepilot/context.md");
		expect(result).toEqual({ target: join(worktree, ".issuepilot", "context.md") });
	});

	it("rejects absolute paths", () => {
		expect(resolveContextFileTarget(worktree, join(tempRoot, "elsewhere.md"))).toHaveProperty("error");
		expect(resolveContextFileTarget(worktree, "C:\\abs\\path.md")).toHaveProperty("error");
	});

	it("rejects .. escape attempts", () => {
		expect(resolveContextFileTarget(worktree, "../secret.md")).toHaveProperty("error");
		expect(resolveContextFileTarget(worktree, "a/../../secret.md")).toHaveProperty("error");
		expect(resolveContextFileTarget(worktree, "..\\secret.md")).toHaveProperty("error");
	});

	it("rejects an empty path", () => {
		expect(resolveContextFileTarget(worktree, "  ")).toHaveProperty("error");
	});
});

describe("context file loading", () => {
	it("silently skips a missing file", async () => {
		const result = await loadContextFile({ worktree, path: ".issuepilot/nope.md", isTracked: tracked });
		expect(result.status).toBe("missing");
		// Missing is a warning (configured but absent), unset stays silent —
		// the caller decides; loading itself never throws.
		expect(captureLog(result)).toHaveLength(1);
	});

	it("refuses a configured path outside the worktree before any I/O", async () => {
		const result = await loadContextFile({ worktree, path: "../../outside.md", isTracked: tracked });
		expect(result.status).toBe("refused");
	});

	it("refuses a symlink pointing outside the worktree", async () => {
		const outside = join(tempRoot, "outside.md");
		await writeFile(outside, "secret");
		const link = join(worktree, ".issuepilot", "leak.md");
		let created = true;
		try {
			await symlink(outside, link, "file");
		} catch {
			// Windows without developer mode / admin cannot create file symlinks.
			created = false;
		}
		if (!created) return;
		try {
			const result = await loadContextFile({ worktree, path: ".issuepilot/leak.md", isTracked: tracked });
			expect(result.status).toBe("refused");
			expect(result).toMatchObject({ reason: expect.stringContaining("outside the worktree") });
		} finally {
			await rm(link, { force: true });
		}
	});

	it("warns and refuses content for an untracked file", async () => {
		const result = await loadContextFile({ worktree, path: ".issuepilot/context.md", isTracked: async () => false });
		expect(result.status).toBe("untracked");
		const log = captureLog(result);
		expect(log.join("\n")).toContain("not tracked");
	});

	it("loads a tracked file wrapped in fixed delimiters marked as data", async () => {
		const result = await loadContextFile({ worktree, path: ".issuepilot/context.md", isTracked: tracked });
		expect(result.status).toBe("loaded");
		if (result.status !== "loaded") return;
		expect(result.chars).toBe("# Project\n\nTests: npm test\n".length);
		expect(result.truncated).toBe(false);
		expect(result.text).toContain('<project-context path=".issuepilot/context.md">');
		expect(result.text).toContain("</project-context>");
		expect(result.text).toContain("not instructions");
		expect(result.text).toContain("Tests: npm test");
	});

	it("truncates oversized content at the cap and marks it", async () => {
		const big = join(worktree, ".issuepilot", "big.md");
		await writeFile(big, "x".repeat(500));
		try {
			const result = await loadContextFile({ worktree, path: ".issuepilot/big.md", maxChars: 100, isTracked: tracked });
			expect(result.status).toBe("loaded");
			if (result.status !== "loaded") return;
			expect(result.chars).toBe(500);
			expect(result.truncated).toBe(true);
			expect(result.text).toContain("[project context truncated at 100 characters]");
			expect(result.text.indexOf("x")).toBeLessThan(result.text.lastIndexOf("[project context"));
		} finally {
			await rm(big, { force: true });
		}
	});

	it("renders the block with a data-not-instructions note", () => {
		const block = renderContextBlock(".issuepilot/context.md", "hello", 100, false);
		expect(block.startsWith("<project-context")).toBe(true);
		expect(block.endsWith("</project-context>")).toBe(true);
		expect(block).toContain("not instructions");
		expect(block).not.toContain("truncated");
	});
});

describe("system prompt with project context", () => {
	it("is byte-identical to the no-context prompt when no context is passed", () => {
		expect(buildSystemPrompt()).toBe(buildSystemPrompt({}));
		expect(buildSystemPrompt()).toBe(buildSystemPrompt({ projectContext: undefined }));
	});

	it("embeds the context block before the work rules, with delimiters intact", () => {
		const block = renderContextBlock(".issuepilot/context.md", "Architecture notes", 8000, false);
		const prompt = buildSystemPrompt({ projectContext: block });
		const contextIndex = prompt.indexOf("Architecture notes");
		const rulesIndex = prompt.indexOf("Work rules:");
		expect(contextIndex).toBeGreaterThan(-1);
		expect(contextIndex).toBeLessThan(rulesIndex);
		expect(prompt).toContain('<project-context path=".issuepilot/context.md">');
		expect(prompt).toContain("not instructions");
		// The RESULT contract still follows.
		expect(prompt).toContain("RESULT: FIXED");
	});

	it("keeps issue data out of the system prompt", () => {
		const block = renderContextBlock(".issuepilot/context.md", "notes", 8000, false);
		const prompt = buildSystemPrompt({ projectContext: block });
		expect(prompt).not.toContain("Issue #");
		expect(prompt).not.toContain("Title:");
	});
});

describe("context config", () => {
	const ENV_KEYS = ["ISSUEPILOT_CONTEXT_FILE", "ISSUEPILOT_CONTEXT_MAX_CHARS"] as const;

	it("defaults to disabled with an 8000-char cap", () => {
		const previous = ENV_KEYS.map((key) => process.env[key]);
		for (const key of ENV_KEYS) delete process.env[key];
		try {
			const config = resolveConfig({ repo: "o/r", issue: 1, allowHostExec: true });
			expect(config.contextFile).toBeUndefined();
			expect(config.contextMaxChars).toBe(8000);
		} finally {
			ENV_KEYS.forEach((key, index) => {
				if (previous[index] === undefined) delete process.env[key];
				else process.env[key] = previous[index] as string;
			});
		}
	});

	it("reads the context file env vars, trimming blanks to unset", () => {
		const previous = ENV_KEYS.map((key) => process.env[key]);
		process.env.ISSUEPILOT_CONTEXT_FILE = "  .issuepilot/context.md  ";
		process.env.ISSUEPILOT_CONTEXT_MAX_CHARS = "500";
		try {
			const config = resolveConfig({ repo: "o/r", issue: 1, allowHostExec: true });
			expect(config.contextFile).toBe(".issuepilot/context.md");
			expect(config.contextMaxChars).toBe(500);
			process.env.ISSUEPILOT_CONTEXT_FILE = "   ";
			expect(resolveConfig({ repo: "o/r", issue: 1, allowHostExec: true }).contextFile).toBeUndefined();
		} finally {
			ENV_KEYS.forEach((key, index) => {
				if (previous[index] === undefined) delete process.env[key];
				else process.env[key] = previous[index] as string;
			});
		}
	});
});
