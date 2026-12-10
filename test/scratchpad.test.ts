import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildSystemPrompt, type IssueInput } from "../src/agent/prompt.ts";
import {
	createScratchpadTools,
	resetScratchpad,
	SCRATCHPAD_MAX_CHARS,
	SCRATCHPAD_PATH,
	scratchpadChars,
} from "../src/agent/scratchpad.ts";
import { resolveSessionToolNames } from "../src/agent/session.ts";

let tempRoot: string;
let worktree: string;
let tools: ReturnType<typeof createScratchpadTools>;

beforeAll(async () => {
	tempRoot = await mkdtemp(join(tmpdir(), "issuepilot-scratchpad-"));
	worktree = join(tempRoot, "worktree");
	tools = createScratchpadTools(worktree);
});

afterAll(async () => {
	await rm(tempRoot, { recursive: true, force: true });
});

function toolNamed(name: string) {
	const tool = tools.find((candidate) => candidate.name === name);
	if (!tool) throw new Error(`scratchpad tool ${name} not registered`);
	return tool;
}

// The SDK's execute signature carries update/extension context slots the
// scratchpad tools never use; tests pass empty stand-ins for them.
const callRead = () => toolNamed("scratchpad_read").execute("id", {}, undefined, undefined, {} as never);
const callWrite = (content: string) => toolNamed("scratchpad_write").execute("id", { content }, undefined, undefined, {} as never);

function resultText(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
	return result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
}

describe("scratchpad tools", () => {
	it("starts empty every run", async () => {
		const result = await callRead();
		expect(resultText(result)).toContain("empty");
		expect(await scratchpadChars(worktree)).toBeUndefined();
	});

	it("writes and reads back confirmed notes", async () => {
		const write = await callWrite("Tests: npm test\nRoot cause: src/x.ts");
		expect(write.isError).toBeUndefined();
		expect(await readFile(join(worktree, SCRATCHPAD_PATH), "utf8")).toBe("Tests: npm test\nRoot cause: src/x.ts");
		expect(await scratchpadChars(worktree)).toBe("Tests: npm test\nRoot cause: src/x.ts".length);
		expect(resultText(await callRead())).toContain("Root cause: src/x.ts");
	});

	it("replaces the whole file on each write", async () => {
		await callWrite("first");
		await callWrite("second");
		expect(await readFile(join(worktree, SCRATCHPAD_PATH), "utf8")).toBe("second");
	});

	it("rejects an over-cap write without touching the file", async () => {
		await callWrite("keep me");
		const result = await callWrite("x".repeat(SCRATCHPAD_MAX_CHARS + 1));
		expect(result.isError).toBe(true);
		const text = resultText(result);
		expect(text).toContain("rejected");
		expect(text).toContain(String(SCRATCHPAD_MAX_CHARS));
		expect(await readFile(join(worktree, SCRATCHPAD_PATH), "utf8")).toBe("keep me");
	});

	it("accepts a write exactly at the cap", async () => {
		const result = await callWrite("y".repeat(SCRATCHPAD_MAX_CHARS));
		expect(result.isError).toBeUndefined();
	});

	it("resets the file between runs", async () => {
		await callWrite("stale run notes");
		await resetScratchpad(worktree);
		expect(await scratchpadChars(worktree)).toBeUndefined();
		expect(resultText(await callRead())).toContain("empty");
	});
});

describe("scratchpad session wiring", () => {
	it("appends the scratchpad tools to the allowlist only when enabled", () => {
		const base = ["read", "bash", "edit", "write", "grep", "todo", "fetch", "search"];
		expect(resolveSessionToolNames({ tools: base })).toEqual(base);
		const enabled = resolveSessionToolNames({ tools: base, scratchpad: true });
		expect(enabled).toContain("scratchpad_read");
		expect(enabled).toContain("scratchpad_write");
		expect(enabled.slice(0, base.length)).toEqual(base);
	});
});

describe("scratchpad prompt hint", () => {
	const issue: IssueInput = {
		repo: "owner/repo",
		number: 42,
		title: "Crash on empty input",
		body: "Steps:\n1. run x",
		comments: [],
	};

	it("keeps the prompt byte-identical when the scratchpad is off", () => {
		expect(buildSystemPrompt(issue)).toBe(buildSystemPrompt(issue, { scratchpad: false }));
	});

	it("adds one hint naming the file and tools when enabled", () => {
		const prompt = buildSystemPrompt(issue, { scratchpad: true });
		expect(prompt).toContain(".issuepilot/notes.md");
		expect(prompt).toContain("scratchpad_write");
		expect(prompt).toContain("scratchpad_read");
		expect(prompt).toContain("4,000 characters");
		expect(prompt).toContain("never committed");
		// The RESULT contract still terminates the prompt.
		expect(prompt.trimEnd().endsWith("- BLOCKED other: any other blocker")).toBe(true);
	});
});
