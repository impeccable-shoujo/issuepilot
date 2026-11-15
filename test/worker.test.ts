import { describe, expect, it } from "vitest";
import { parseOutcome, type WorkerDeps, type WorkerMessage, type WorkerSession } from "../src/worker.ts";
import { resolveConfig } from "../src/config.ts";
import type { SafetyGateState } from "../src/safety/extension.ts";

function assistantMessage(text: string, costTotal = 0.1): WorkerMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		usage: { cost: { total: costTotal }, input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
	};
}

function fakeSession(messages: WorkerMessage[]): WorkerSession {
	return {
		prompt: async () => {},
		subscribe: () => () => {},
		abort: async () => {},
		state: { messages },
		dispose: () => {},
	};
}

function makeDeps(options: {
	session: WorkerSession;
	changes: { dirty: boolean; stat: string };
	issue?: Record<string, unknown>;
}) {
	const calls: { git: string[]; comments: string[]; prs: unknown[] } = { git: [], comments: [], prs: [] };
	const deps: WorkerDeps = {
		createGithubClient: () => ({
			getIssue: async () => ({
				number: 42,
				title: "Crash on empty input",
				body: "steps",
				comments: [{ author: "alice", body: "dup" }],
			}),
			selfLogin: async () => "issuepilot-bot",
			assignToIssue: async (_number, login) => {
				calls.git.push(`assign ${login}`);
			},
			commentOnIssue: async (_number, body) => {
				calls.comments.push(body);
			},
			openDraftPr: async (input) => {
				calls.prs.push(input);
				return "https://github.com/owner/repo/pull/7";
			},
		}),
		git: {
			cloneRepo: async (repo, dir) => {
				calls.git.push(`clone ${repo} ${dir}`);
			},
			captureBase: async () => "base-sha",
			createFixBranch: async (_dir, branch) => {
				calls.git.push(`branch ${branch}`);
			},
			collectChanges: async () => options.changes,
			commitFix: async (_dir, issue, summary) => {
				calls.git.push(`commit #${issue} ${summary}`);
				return "abc1234";
			},
			pushBranch: async (_dir, branch) => {
				calls.git.push(`push ${branch}`);
			},
			defaultBranch: async () => "main",
		},
		createSession: async () => ({ session: options.session, dispose: () => {} }),
		now: () => 1_000,
		randomId: () => "xyz",
	};
	return { deps, calls };
}

const gateState: SafetyGateState = { blocked: [] };

// The delivery path requires a token to push; tests only assert the calls were made.
process.env.GITHUB_TOKEN = process.env.GITHUB_TOKEN ?? "test-token";

describe("worker pipeline", () => {
	it("opens a draft PR and comments when the agent reports FIXED with changes", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("work done\nRESULT: FIXED guard empty input")]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: true, stat: " src/x.ts | 2 +" } });
		const config = resolveConfig({ repo: "owner/repo", issue: 42, comment: true });

		const result = await runIssue(config, deps);

		expect(result.record.status).toBe("pr_opened");
		expect(result.record.failureCategory).toBeUndefined();
		expect(result.prUrl).toBe("https://github.com/owner/repo/pull/7");
		expect(result.record.costUsd).toBeCloseTo(0.1);
		expect(calls.git.some((entry) => entry.startsWith("commit #42"))).toBe(true);
		expect(calls.git.some((entry) => entry.startsWith("push issuepilot/issue-42"))).toBe(true);
		expect(calls.comments.length).toBe(2);
		expect(calls.comments[0]).toContain("claimed this issue");
		expect(calls.comments[0]).toContain("Plan");
		expect(calls.git.some((entry) => entry.startsWith("assign issuepilot-bot"))).toBe(true);
		expect(calls.comments[1]).toContain("opened draft PR");
	});

	it("reports failure without opening a PR when the agent cannot reproduce", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("RESULT: CANNOT_REPRODUCE no failing test")]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: false, stat: "" } });
		const config = resolveConfig({ repo: "owner/repo", issue: 42, comment: true });

		const result = await runIssue(config, deps);

		expect(result.record.status).toBe("failed");
		expect(result.record.failureCategory).toBe("cannot_reproduce");
		expect(result.prUrl).toBeUndefined();
		expect(calls.prs.length).toBe(0);
		expect(calls.comments[1]).toContain("CANNOT_REPRODUCE".length > 0 ? "Reason" : "Reason");
		expect(calls.comments[1]).toContain("no failing test");
	});

	it("marks budget_exceeded when spend passes the cap", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("mid-work", 0.4), assistantMessage("more", 0.4)]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: false, stat: "" } });
		const config = resolveConfig({ repo: "owner/repo", issue: 42, budgetUsd: 0.5, comment: true });

		// The budget check runs on session events; fire one as soon as the worker subscribes.
		session.subscribe = (fn: (event: unknown) => void) => {
			fn(undefined);
			return () => {};
		};
		const result = await runIssue(config, deps);

		expect(result.record.status).toBe("budget_exceeded");
		expect(result.record.failureCategory).toBe("budget");
		expect(calls.prs.length).toBe(0);
		expect(calls.comments.at(-1)).toContain("budget");
	});

	it("reports no-changes failure when the agent says FIXED on a clean worktree", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("RESULT: FIXED nothing actually changed")]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: false, stat: "" } });
		const config = resolveConfig({ repo: "owner/repo", issue: 42, comment: false });

		const result = await runIssue(config, deps);

		expect(result.record.status).toBe("failed");
		expect(result.record.failureCategory).toBe("tests_failed");
		expect(calls.comments.length).toBe(0);
	});

	it("comments a worker error when cloning fails", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: false, stat: "" } });
		deps.git.cloneRepo = async () => {
			throw new Error("network down");
		};
		const config = resolveConfig({ repo: "owner/repo", issue: 42, comment: true });

		const result = await runIssue(config, deps);

		expect(result.record.status).toBe("failed");
		expect(result.record.failureCategory).toBe("other");
		expect(result.record.outcome).toContain("network down");
		expect(calls.comments.at(-1)).toContain("internal error");
	});
});
