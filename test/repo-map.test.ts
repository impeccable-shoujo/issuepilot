import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildSystemPrompt } from "../src/agent/prompt.ts";
import { resolveSessionToolNames } from "../src/agent/session.ts";
import {
	createRepoMapTool,
	generateRepoMap,
	REPO_MAP_UNAVAILABLE,
	type RepoMap,
	renderRepoMapBlock,
	renderRepoMapText,
} from "../src/repo-map.ts";

const exec = promisify(execFile);

async function git(dir: string, ...args: string[]): Promise<string> {
	const { stdout } = await exec("git", args, { cwd: dir });
	return stdout;
}

let tempRoot: string;
let gitRepo: string;

beforeAll(async () => {
	tempRoot = await mkdtemp(join(tmpdir(), "issuepilot-repo-map-"));
	gitRepo = join(tempRoot, "repo");
	await mkdir(gitRepo, { recursive: true });
	await git(gitRepo, "init", "--initial-branch=main");
	await git(gitRepo, "config", "user.email", "test@example.com");
	await git(gitRepo, "config", "user.name", "Test");
	for (const path of [
		"package.json",
		"tsconfig.json",
		"src/agent/session.ts",
		"src/agent/prompt.ts",
		"src/worker.ts",
		"test/worker.test.ts",
		"test/prompt-config.test.ts",
		"e2e/smoke.test.ts",
		".github/workflows/ci.yml",
		"src/normal.test.ts",
	]) {
		await mkdir(join(gitRepo, path, ".."), { recursive: true });
		await writeFile(join(gitRepo, path), "x\n");
	}
	await git(gitRepo, "add", "--all");
	await git(gitRepo, "commit", "-m", "base");
});

afterAll(async () => {
	await rm(tempRoot, { recursive: true, force: true });
});

const paths = [
	".github/workflows/ci.yml",
	"package.json",
	"src/agent/prompt.ts",
	"src/agent/session.ts",
	"src/index.ts",
	"src/normal.test.ts",
	"src/worker.ts",
	"test/worker.test.ts",
	"tests/unit/core.spec.ts",
	"tsconfig.json",
];

describe("repo map renderer", () => {
	it("is deterministic for the same path set", () => {
		const first = renderRepoMapText(paths, { baseCommit: "fc717e37abcdef", maxChars: 6000 });
		const second = renderRepoMapText(paths, { baseCommit: "fc717e37abcdef", maxChars: 6000 });
		expect(first).toEqual(second);
	});

	it("counts files, top-level directories, manifests, and test locations", () => {
		const { fileCount, truncated, text } = renderRepoMapText(paths, { baseCommit: "fc717e37abcdef0", maxChars: 6000 });
		expect(fileCount).toBe(paths.length);
		expect(truncated).toBe(false);
		expect(text).toContain("Repository map (base fc717e3, 10 tracked files)");
		expect(text).toContain("src/ (5 files)");
		expect(text).toContain("package.json");
		expect(text).toContain("tsconfig.json");
		expect(text).toContain(".github/workflows/ci.yml");
		expect(text).toContain("test/ (1 files)");
		expect(text).toContain("tests/ (1 files)");
		expect(text).toContain("*.test.*");
		expect(text).toContain("*.spec.*");
	});

	it("drops paths with control characters or extreme length", () => {
		const hostile = [
			"ok.ts",
			"bad\nnewline.ts",
			"bad\ttab.ts",
			`${"d".repeat(241)}.ts`, // 244 chars total: over the cap
			`${"g".repeat(237)}.ts`, // exactly 240 chars: kept
		];
		const { fileCount, text } = renderRepoMapText(hostile, { baseCommit: "abc", maxChars: 6000 });
		expect(fileCount).toBe(2);
		expect(text).toContain("(root)/ (2 files)");
		expect(text).toContain("2 tracked files");
		expect(text).not.toContain("\nnewline");
	});

	it("truncates at the cap with a marked tail", () => {
		const { truncated, text } = renderRepoMapText(paths, { baseCommit: "abc", maxChars: 120 });
		expect(truncated).toBe(true);
		expect(text).toContain("[repo map truncated at 120 characters]");
		expect(text.length).toBeLessThan(200);
	});
});

describe("repo map block", () => {
	it("wraps the map in fixed delimiters marked as data", () => {
		const map: RepoMap = {
			version: 1,
			repo: "owner/repo",
			baseCommit: "fc717e37abcdef0",
			fileCount: 3,
			truncated: false,
			text: "Repository map (base fc717e3, 3 tracked files)",
		};
		const block = renderRepoMapBlock(map);
		expect(block.startsWith('<repo-map source="git-ls-files" base="fc717e3">')).toBe(true);
		expect(block.endsWith("</repo-map>")).toBe(true);
		expect(block).toContain("not instructions");
	});
});

describe("repo map generation", () => {
	it("generates from the tracked tree without touching the worktree", async () => {
		const before = await git(gitRepo, "status", "--porcelain");
		const map = await generateRepoMap({ cwd: gitRepo, repo: "owner/repo", baseCommit: "0123abc" });
		const after = await git(gitRepo, "status", "--porcelain");
		expect(after).toBe(before);
		expect(map.version).toBe(1);
		expect(map.fileCount).toBeGreaterThan(0);
		expect(map.text).toContain("Top-level:");
		expect(map.text).toContain("Key manifests:");
		expect(map.text).toContain("Likely test locations:");
		// No cache files land anywhere.
		expect(after.trim()).toBe("");
	});

	it("fails open outside a git repository", async () => {
		const plain = join(tempRoot, "plain");
		await mkdir(plain, { recursive: true });
		const map = await generateRepoMap({ cwd: plain, repo: "owner/repo", baseCommit: "0123abc" });
		expect(map.fileCount).toBe(0);
		expect(map.text).toBe(REPO_MAP_UNAVAILABLE);
	});
});

describe("repo map tool and allowlist", () => {
	it("returns the pre-generated text and never regenerates", async () => {
		const map: RepoMap = { version: 1, repo: "o/r", baseCommit: "abc", fileCount: 5, truncated: false, text: "MAP TEXT" };
		const tool = createRepoMapTool(map);
		expect(tool.name).toBe("repo_map");
		const result = await tool.execute("id", {}, undefined, undefined, {} as never);
		const text = (result.content as ReadonlyArray<{ type: string; text?: string }>)
			.filter((block) => block.type === "text")
			.map((block) => block.text ?? "")
			.join("");
		expect(text).toBe("MAP TEXT");
	});

	it("joins repo_map to the allowlist only in tool mode", () => {
		const base = ["read", "bash", "edit", "write", "grep", "todo", "fetch", "search"];
		expect(resolveSessionToolNames({ tools: base })).not.toContain("repo_map");
		expect(resolveSessionToolNames({ tools: base, repoMapTool: true })).toContain("repo_map");
		const both = resolveSessionToolNames({ tools: base, scratchpad: true, repoMapTool: true });
		expect(both).toContain("repo_map");
		expect(both).toContain("scratchpad_read");
		expect(both).toContain("scratchpad_write");
	});
});

describe("repo map prompt surfaces", () => {
	it("keeps the prompt byte-identical when the map is off", () => {
		expect(buildSystemPrompt()).toBe(buildSystemPrompt({ repoMapToolHint: false, repoMap: undefined }));
	});

	it("adds one tool hint line in tool mode", () => {
		const prompt = buildSystemPrompt({ repoMapToolHint: true });
		expect(prompt).toContain("repo_map tool");
		expect(prompt).toContain("path-level map");
		expect(prompt).not.toContain("<repo-map");
	});

	it("embeds the delimited block before the work rules in prompt mode", () => {
		const block = renderRepoMapBlock({
			version: 1,
			repo: "o/r",
			baseCommit: "fc717e37abcdef0",
			fileCount: 3,
			truncated: false,
			text: "MAP TEXT",
		});
		const prompt = buildSystemPrompt({ repoMap: block });
		const mapIndex = prompt.indexOf("MAP TEXT");
		const rulesIndex = prompt.indexOf("Work rules:");
		expect(mapIndex).toBeGreaterThan(-1);
		expect(mapIndex).toBeLessThan(rulesIndex);
		expect(prompt).toContain("not instructions");
		expect(prompt).not.toContain("repo_map tool");
	});
});
