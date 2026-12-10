import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildIssueMessage, buildSystemPrompt, type IssueInput } from "../src/agent/prompt.ts";
import { agentSafeEnv, loadDotEnv, parseIssueRef, resolveConfig, resolveServeConfig } from "../src/config.ts";
import { parseOutcome } from "../src/outcome.ts";

describe("prompt builder", () => {
	const issue: IssueInput = {
		repo: "owner/repo",
		number: 42,
		title: "Crash on empty input",
		body: "Steps:\n1. run x",
		comments: ["@alice: also on Windows"],
	};

	it("carries the issue in the first user message, not the system prompt", () => {
		const message = buildIssueMessage(issue);
		expect(message).toContain("Fix issue #42 in owner/repo");
		expect(message).toContain("Title: Crash on empty input");
		expect(message).toContain("Steps:\n1. run x");
		expect(message).toContain("@alice: also on Windows");
		expect(message).toContain("RESULT line");

		const prompt = buildSystemPrompt();
		expect(prompt).not.toContain("42");
		expect(prompt).not.toContain("owner/repo");
		expect(prompt).not.toContain("Crash on empty input");
		expect(prompt).not.toContain("Steps:");
		expect(prompt).not.toContain("@alice");
	});

	it("caps untrusted issue text before it reaches the first message", () => {
		const message = buildIssueMessage({
			...issue,
			title: "t".repeat(600),
			body: "b".repeat(25_000),
			comments: ["c".repeat(5_000)],
		});
		expect(message).toContain("[title truncated at 500 characters]");
		expect(message).toContain("[issue body truncated at 20000 characters]");
		expect(message).toContain("[comment truncated at 4000 characters]");
	});

	it("states the six phases and the RESULT contract", () => {
		const prompt = buildSystemPrompt();
		for (const phase of ["Understand", "Reproduce", "Locate", "Fix", "Verify", "Deliver"]) {
			expect(prompt).toContain(phase);
		}
		expect(prompt).toContain("RESULT: FIXED");
		expect(prompt).toContain("RESULT: CANNOT_REPRODUCE");
		expect(prompt).toContain("RESULT: BLOCKED");
		expect(prompt).toMatch(/never run git push/i);
		expect(prompt).toContain("Scope discipline");
		expect(prompt).toContain("Never fix anything the issue does not describe");
		expect(prompt).toContain("Do not change any source file until this reproduction exists and fails");
		expect(prompt).toContain(".issuepilot/repro.");
		expect(prompt).toContain("The worker reruns this script itself");
		// Todo threshold aligned with the product doc (v2 §4): >=3 tasks.
		expect(prompt).toContain("at least 3 tasks");
	});

	it("is stable across calls and independent of memory features by default", () => {
		expect(buildSystemPrompt()).toBe(buildSystemPrompt({}));
		expect(buildSystemPrompt()).toBe(buildSystemPrompt({ projectContext: undefined, scratchpad: false }));
	});
});

describe("config", () => {
	it("parses owner/repo#42 references", () => {
		expect(parseIssueRef("owner/repo#42")).toEqual({ repo: "owner/repo", issue: 42 });
		expect(parseIssueRef("owner/repo")).toBeNull();
		expect(parseIssueRef("42")).toBeNull();
	});

	it("uses real-run headroom for the default token and time caps", () => {
		const config = resolveConfig({ repo: "o/r", issue: 1, allowHostExec: true });
		expect(config.budgetTokens).toBe(500_000);
		expect(config.timeoutMinutes).toBe(60);
	});

	it("requires a container image for run unless host execution is explicitly allowed", () => {
		const previousImage = process.env.ISSUEPILOT_EXEC_IMAGE;
		const previousAllow = process.env.ISSUEPILOT_ALLOW_HOST_EXEC;
		delete process.env.ISSUEPILOT_EXEC_IMAGE;
		delete process.env.ISSUEPILOT_ALLOW_HOST_EXEC;
		try {
			expect(() => resolveConfig({ repo: "o/r", issue: 1 })).toThrow(/ISSUEPILOT_EXEC_IMAGE/);
			expect(resolveConfig({ repo: "o/r", issue: 1, execImage: "node:24-slim" }).execImage).toBe("node:24-slim");
			expect(resolveConfig({ repo: "o/r", issue: 1, allowHostExec: true }).allowHostExec).toBe(true);
		} finally {
			if (previousImage === undefined) delete process.env.ISSUEPILOT_EXEC_IMAGE;
			else process.env.ISSUEPILOT_EXEC_IMAGE = previousImage;
			if (previousAllow === undefined) delete process.env.ISSUEPILOT_ALLOW_HOST_EXEC;
			else process.env.ISSUEPILOT_ALLOW_HOST_EXEC = previousAllow;
		}
	});

	it("applies flag overrides over environment defaults", () => {
		const config = resolveConfig({ repo: "o/r", issue: 1, budgetUsd: 2, allowHostExec: true });
		expect(config.budgetUsd).toBe(2);
		expect(config.comment).toBe(true);
	});

	it("disables comments via flag", () => {
		const config = resolveConfig({ repo: "o/r", issue: 1, comment: false, allowHostExec: true });
		expect(config.comment).toBe(false);
	});

	it("requires a webhook secret for serve", () => {
		delete process.env.ISSUEPILOT_WEBHOOK_SECRET;
		expect(resolveServeConfig()).toMatchObject({ error: expect.stringContaining("ISSUEPILOT_WEBHOOK_SECRET") });
	});

	it("loads a .env file: environment wins, blank placeholders stay unset", async () => {
		const dir = await mkdtemp(join(tmpdir(), "issuepilot-dotenv-"));
		const path = join(dir, ".env");
		await writeFile(
			path,
			"ISSUEPILOT_DOTENV_MARKER=from-file\nISSUEPILOT_DOTENV_EXISTING=from-file\nISSUEPILOT_DOTENV_EMPTY=\n",
		);
		process.env.ISSUEPILOT_DOTENV_EXISTING = "from-env";
		try {
			loadDotEnv(path);
			expect(process.env.ISSUEPILOT_DOTENV_MARKER).toBe("from-file");
			expect(process.env.ISSUEPILOT_DOTENV_EXISTING).toBe("from-env");
			expect(process.env.ISSUEPILOT_DOTENV_EMPTY).toBeUndefined();
		} finally {
			delete process.env.ISSUEPILOT_DOTENV_MARKER;
			delete process.env.ISSUEPILOT_DOTENV_EXISTING;
			delete process.env.ISSUEPILOT_DOTENV_EMPTY;
		}
	});

	it("ignores a missing .env file", () => {
		expect(() => loadDotEnv(join(tmpdir(), "issuepilot-dotenv-missing", ".env"))).not.toThrow();
	});

	it("filters worker secrets from every agent-visible environment", () => {
		const safe = agentSafeEnv({
			PATH: "/usr/bin",
			PI_SESSION: "abc",
			GITHUB_TOKEN: "gh",
			GH_TOKEN: "gh",
			ISSUEPILOT_GITHUB_TOKEN: "gh",
			ISSUEPILOT_API_KEY: "model",
			ISSUEPILOT_WEBHOOK_SECRET: "hook",
			ISSUEPILOT_PUSH_TOKEN: "push",
			BRAVE_API_KEY: "search",
			AWS_SECRET_ACCESS_KEY: "aws",
		});
		expect(safe).toEqual({ PATH: "/usr/bin", PI_SESSION: "abc" });
	});

	it("resolves serve port and trigger label with flag overrides", () => {
		process.env.ISSUEPILOT_WEBHOOK_SECRET = "  secret  ";
		process.env.ISSUEPILOT_WEBHOOK_PORT = "9090";
		process.env.ISSUEPILOT_TRIGGER_LABEL = "fix-me";
		process.env.ISSUEPILOT_EXEC_IMAGE = "node:24-slim";
		try {
			expect(resolveServeConfig()).toEqual({
				port: 9090,
				secret: "secret",
				triggerLabel: "fix-me",
				execImage: "node:24-slim",
				allowHostExec: false,
				allowedRepos: undefined,
			});
			expect(resolveServeConfig({ port: 3000, label: "pilot", execImage: "busybox" })).toEqual({
				port: 3000,
				secret: "secret",
				triggerLabel: "pilot",
				execImage: "busybox",
				allowHostExec: false,
				allowedRepos: undefined,
			});
			delete process.env.ISSUEPILOT_EXEC_IMAGE;
			expect(resolveServeConfig()).toMatchObject({ error: expect.stringContaining("ISSUEPILOT_EXEC_IMAGE") });
		} finally {
			delete process.env.ISSUEPILOT_WEBHOOK_SECRET;
			delete process.env.ISSUEPILOT_WEBHOOK_PORT;
			delete process.env.ISSUEPILOT_TRIGGER_LABEL;
			delete process.env.ISSUEPILOT_EXEC_IMAGE;
		}
	});

	it("allows serve without an image only with explicit host-exec opt-in", () => {
		process.env.ISSUEPILOT_WEBHOOK_SECRET = "secret";
		delete process.env.ISSUEPILOT_EXEC_IMAGE;
		delete process.env.ISSUEPILOT_ALLOW_HOST_EXEC;
		try {
			expect(resolveServeConfig()).toMatchObject({ error: expect.stringContaining("ISSUEPILOT_EXEC_IMAGE") });
			expect(resolveServeConfig({ allowHostExec: true })).toEqual({
				port: 8080,
				secret: "secret",
				triggerLabel: "issuepilot",
				execImage: undefined,
				allowHostExec: true,
				allowedRepos: undefined,
			});
			process.env.ISSUEPILOT_ALLOW_HOST_EXEC = "1";
			expect(resolveServeConfig()).toMatchObject({ allowHostExec: true, execImage: undefined });
		} finally {
			delete process.env.ISSUEPILOT_WEBHOOK_SECRET;
			delete process.env.ISSUEPILOT_ALLOW_HOST_EXEC;
		}
	});

	it("parses the repository allowlist and rejects malformed entries", () => {
		process.env.ISSUEPILOT_WEBHOOK_SECRET = "secret";
		process.env.ISSUEPILOT_EXEC_IMAGE = "node:24-slim";
		process.env.ISSUEPILOT_ALLOWED_REPOS = " owner/repo , other/repo, ";
		try {
			expect(resolveServeConfig()).toMatchObject({ allowedRepos: ["owner/repo", "other/repo"] });
			process.env.ISSUEPILOT_ALLOWED_REPOS = "owner/repo,not-a-repo-ref";
			expect(resolveServeConfig()).toMatchObject({ error: expect.stringContaining("owner/repo values") });
		} finally {
			delete process.env.ISSUEPILOT_WEBHOOK_SECRET;
			delete process.env.ISSUEPILOT_EXEC_IMAGE;
			delete process.env.ISSUEPILOT_ALLOWED_REPOS;
		}
	});
});

describe("outcome parsing", () => {
	it("parses a FIXED result with summary", () => {
		const outcome = parseOutcome("Some explanation.\nRESULT: FIXED guard empty input in parser");
		expect(outcome).toEqual({ kind: "fixed", summary: "guard empty input in parser" });
	});

	it("ignores RESULT lines that are not the final non-empty line", () => {
		expect(parseOutcome("RESULT: FIXED first attempt\nsome trailing prose")).toEqual({ kind: "no_result" });
		expect(parseOutcome("RESULT: FIXED mid-text verdict\n\nthat I then reconsider")).toEqual({ kind: "no_result" });
		expect(parseOutcome("no marker here")).toEqual({ kind: "no_result" });
		expect(parseOutcome("")).toEqual({ kind: "no_result" });
	});

	it("parses cannot_reproduce and blank messages", () => {
		expect(parseOutcome("RESULT: CANNOT_REPRODUCE no failing test found")).toEqual({
			kind: "cannot_reproduce",
			reason: "no failing test found",
		});
	});

	it("parses BLOCKED with its machine-readable category token", () => {
		expect(parseOutcome("RESULT: BLOCKED design the public API shape needs a human decision")).toEqual({
			kind: "blocked",
			reason: "the public API shape needs a human decision",
			category: "needs_design_decision",
		});
		expect(parseOutcome("RESULT: BLOCKED pre-existing the build script fails without my change")).toEqual({
			kind: "blocked",
			reason: "the build script fails without my change",
			category: "pre_existing_failure",
		});
		expect(parseOutcome("RESULT: BLOCKED other rate limits prevent verification")).toEqual({
			kind: "blocked",
			reason: "rate limits prevent verification",
			category: "other",
		});
	});

	it("degrades a BLOCKED line without a category token to other", () => {
		expect(parseOutcome("RESULT: BLOCKED needs a design decision on the public API")).toEqual({
			kind: "blocked",
			reason: "needs a design decision on the public API",
			category: "other",
		});
	});
});
