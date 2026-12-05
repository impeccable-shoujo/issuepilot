import { describe, expect, it } from "vitest";
import { buildSystemPrompt, type IssueInput } from "../src/agent/prompt.ts";
import { parseIssueRef, resolveConfig } from "../src/config.ts";
import { parseOutcome } from "../src/outcome.ts";

describe("prompt builder", () => {
	const issue: IssueInput = {
		repo: "owner/repo",
		number: 42,
		title: "Crash on empty input",
		body: "Steps:\n1. run x",
		comments: ["@alice: also on Windows"],
	};

	it("embeds the issue title, body, and comments", () => {
		const prompt = buildSystemPrompt(issue);
		expect(prompt).toContain("issue #42 in owner/repo");
		expect(prompt).toContain("Crash on empty input");
		expect(prompt).toContain("@alice: also on Windows");
	});

	it("states the six phases and the RESULT contract", () => {
		const prompt = buildSystemPrompt(issue);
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
});

describe("config", () => {
	it("parses owner/repo#42 references", () => {
		expect(parseIssueRef("owner/repo#42")).toEqual({ repo: "owner/repo", issue: 42 });
		expect(parseIssueRef("owner/repo")).toBeNull();
		expect(parseIssueRef("42")).toBeNull();
	});

	it("applies flag overrides over environment defaults", () => {
		const config = resolveConfig({ repo: "o/r", issue: 1, budgetUsd: 2 });
		expect(config.budgetUsd).toBe(2);
		expect(config.comment).toBe(true);
	});

	it("disables comments via flag", () => {
		const config = resolveConfig({ repo: "o/r", issue: 1, comment: false });
		expect(config.comment).toBe(false);
	});
});

describe("outcome parsing", () => {
	it("parses a FIXED result with summary", () => {
		const outcome = parseOutcome("Some explanation.\nRESULT: FIXED guard empty input in parser");
		expect(outcome).toEqual({ kind: "fixed", summary: "guard empty input in parser" });
	});

	it("takes the last RESULT line when repeated", () => {
		const outcome = parseOutcome("RESULT: FIXED first attempt\nRESULT: BLOCKED tests fail");
		expect(outcome).toEqual({ kind: "blocked", reason: "tests fail" });
	});

	it("parses cannot_reproduce and missing markers", () => {
		expect(parseOutcome("RESULT: CANNOT_REPRODUCE no failing test found")).toEqual({
			kind: "cannot_reproduce",
			reason: "no failing test found",
		});
		expect(parseOutcome("no marker here")).toEqual({ kind: "no_result" });
	});
});
