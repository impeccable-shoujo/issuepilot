/**
 * Worker: the task pipeline for one issue — fetch issue, clone a clean copy,
 * run a fix agent session under budget and safety gates, then deliver:
 * branch push, draft PR, and issue comments. Never pushes to the default
 * branch, never merges.
 */

import { createFixSession } from "./agent/session.ts";
import type { RunConfig } from "./config.ts";
import {
	captureBase,
	cloneRepo,
	collectChanges,
	commitFix,
	createFixBranch,
	defaultBranch,
	pushBranch,
} from "./git.ts";
import { GitHubClient, prBody, renderComments, type GhIssue } from "./github/api.ts";
import { makeRunId, writeRunRecord, type FailureCategory, type RunRecord } from "./runs.ts";
import type { SafetyGateState } from "./safety/extension.ts";

/** Outcome the worker parses from the agent's final RESULT line. */
export type AgentOutcome =
	| { kind: "fixed"; summary: string }
	| { kind: "cannot_reproduce"; reason: string }
	| { kind: "blocked"; reason: string }
	| { kind: "no_result" };

/** The session surface the worker uses; structural so tests can inject fakes. */
export interface WorkerMessage {
	role: string;
	content?: string | ReadonlyArray<{ type: string; text?: string }>;
	usage?: {
		cost?: { total?: number };
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
	};
}

export interface WorkerSession {
	prompt(text: string): Promise<void>;
	subscribe(listener: (event: unknown) => void): () => void;
	abort(): Promise<void>;
	readonly state: { readonly messages: readonly WorkerMessage[] };
	dispose(): void;
}

export interface CreatedSession {
	session: WorkerSession;
	dispose: () => void;
}

export interface WorkerDeps {
	/** GitHub client factory; injectable so tests run without gh. */
	createGithubClient: (repo: string) => Pick<
		GitHubClient,
		"getIssue" | "commentOnIssue" | "openDraftPr" | "selfLogin" | "assignToIssue"
	>;
	git: {
		cloneRepo: typeof cloneRepo;
		captureBase: typeof captureBase;
		createFixBranch: typeof createFixBranch;
		collectChanges: typeof collectChanges;
		commitFix: typeof commitFix;
		pushBranch: typeof pushBranch;
		defaultBranch: typeof defaultBranch;
	};
	createSession: (options: {
		cwd: string;
		config: RunConfig;
		issue: { repo: string; number: number; title: string; body: string; comments: string[] };
		gateState: SafetyGateState;
	}) => Promise<CreatedSession>;
	now: () => number;
	randomId: () => string;
}

export interface WorkerResult {
	record: RunRecord;
	recordPath: string | undefined;
	prUrl: string | undefined;
}

export const DEFAULT_DEPS: WorkerDeps = {
	createGithubClient: (repo) => new GitHubClient(repo),
	git: { cloneRepo, captureBase, createFixBranch, collectChanges, commitFix, pushBranch, defaultBranch },
	createSession: createFixSession,
	now: () => Date.now(),
	randomId: () => Math.random().toString(36).slice(2, 8),
};

interface UsageTotals {
	costUsd: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

function emptyTotals(): UsageTotals {
	return { costUsd: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

/**
 * Sum usage across the session's messages. `Usage.cost.total` is the
 * provider-billed cost when reported, otherwise a catalog estimate.
 */
function foldUsage(messages: readonly WorkerMessage[]): UsageTotals {
	const totals = emptyTotals();
	for (const message of messages) {
		const usage = message.role === "assistant" ? message.usage : undefined;
		if (!usage) continue;
		totals.costUsd += usage.cost?.total ?? 0;
		totals.input += usage.input ?? 0;
		totals.output += usage.output ?? 0;
		totals.cacheRead += usage.cacheRead ?? 0;
		totals.cacheWrite += usage.cacheWrite ?? 0;
	}
	return totals;
}

/** Parse the RESULT marker from the agent's final message text. */
export function parseOutcome(lastAssistantText: string): AgentOutcome {
	const matches = [...lastAssistantText.matchAll(/^RESULT:\s*(FIXED|CANNOT_REPRODUCE|BLOCKED)\b[ \t]*(.*)$/gm)];
	const last = matches.at(-1);
	if (!last) return { kind: "no_result" };
	if (last[1] === "FIXED") return { kind: "fixed", summary: last[2]?.trim() || "fix applied" };
	if (last[1] === "CANNOT_REPRODUCE") return { kind: "cannot_reproduce", reason: last[2]?.trim() || "not reported" };
	return { kind: "blocked", reason: last[2]?.trim() || "not reported" };
}

function lastAssistantText(session: WorkerSession): string {
	const messages = session.state.messages;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role === "assistant") {
			if (typeof message.content === "string") return message.content;
			return (message.content ?? [])
				.filter((block) => block.type === "text")
				.map((block) => block.text ?? "")
				.join("\n");
		}
	}
	return "";
}

function failureCategory(outcome: AgentOutcome): FailureCategory {
	if (outcome.kind === "cannot_reproduce") return "cannot_reproduce";
	return "other";
}

/** The six-phase plan posted when the bot claims an issue. */
const CLAIM_PLAN = [
	"1. Understand the issue and the relevant code",
	"2. Reproduce: make the reported symptom fail reliably",
	"3. Locate the root cause",
	"4. Apply the minimal fix",
	"5. Verify: reproduction passes and the full suite passes",
	"6. Deliver: push a branch and open a draft PR",
].join("\n");

/** Run the full pipeline for one issue. */
export async function runIssue(config: RunConfig, deps: WorkerDeps = DEFAULT_DEPS): Promise<WorkerResult> {
	const client = deps.createGithubClient(config.repo);
	const runId = makeRunId(new Date(), config.issue);
	const gateState: SafetyGateState = { blocked: [] };
	const startedAt = deps.now();
	let exceededBudget = false;
	let timedOut = false;
	let created: CreatedSession | undefined;

	const comment = async (body: string): Promise<void> => {
		if (!config.comment) return;
		try {
			await client.commentOnIssue(config.issue, body);
		} catch (error) {
			console.error(`[issuepilot] failed to comment on issue: ${error instanceof Error ? error.message : error}`);
		}
	};

	const record: RunRecord = {
		id: `${runId}-${deps.randomId()}`,
		repo: config.repo,
		issue: config.issue,
		status: "failed",
		failureCategory: undefined,
		outcome: "",
		prUrl: undefined,
		branch: undefined,
		model: config.model,
		phases: { startedAt, finishedAt: undefined },
		costUsd: 0,
		tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		blockedCommands: [],
	};

	const finish = async (outcome: string, category: FailureCategory | undefined): Promise<WorkerResult> => {
		record.outcome = outcome;
		record.failureCategory = category;
		record.phases.finishedAt = deps.now();
		const totals = foldUsage(created?.session.state.messages ?? []);
		record.costUsd = totals.costUsd;
		record.tokens = { input: totals.input, output: totals.output, cacheRead: totals.cacheRead, cacheWrite: totals.cacheWrite };
		record.blockedCommands = gateState.blocked;
		await writeRunRecord(config.runsDir, record);
		return { record, recordPath: `${config.runsDir}/${record.id}.json`, prUrl: record.prUrl };
	};

	// Claim the issue: self-assign plus a plan comment, so taking the job is visible.
	// Assignment failure must not abort the run.
	try {
		await client.assignToIssue(config.issue, await client.selfLogin());
	} catch (error) {
		console.error(`[issuepilot] failed to self-assign issue: ${error instanceof Error ? error.message : error}`);
	}
	await comment(
		`IssuePilot claimed this issue (run \`${record.id}\`).\n\nPlan:\n${CLAIM_PLAN}\n\nA draft PR or a failure report will follow in this thread.`,
	);

	const worktree = `${config.workDir}/${record.id}`;
	try {
		const issue = await client.getIssue(config.issue);
		await deps.git.cloneRepo(config.repo, worktree, { token: process.env.GITHUB_TOKEN, protocol: config.gitProtocol });
		const branch = `issuepilot/issue-${config.issue}-${deps.randomId()}`;
		record.branch = branch;
		await deps.git.createFixBranch(worktree, branch);
		const base = await deps.git.captureBase(worktree);

		const { session, dispose } = await deps.createSession({
			cwd: worktree,
			config,
			issue: { repo: config.repo, number: issue.number, title: issue.title, body: issue.body, comments: renderComments(issue) },
			gateState,
		});
		created = { session, dispose };

		const timeout = setTimeout(() => {
			timedOut = true;
			void session.abort();
		}, config.timeoutMinutes * 60 * 1000);
		const unsubscribe = session.subscribe(() => {
			if (exceededBudget) return;
			if (foldUsage(session.state.messages).costUsd <= config.budgetUsd) return;
			exceededBudget = true;
			console.error(`[issuepilot] budget of $${config.budgetUsd} exceeded, aborting`);
			void session.abort();
		});

		try {
			await session.prompt(
				`Fix issue #${config.issue} in ${config.repo}. Its full text is in your instructions. Finish with a RESULT line.`,
			);
		} finally {
			clearTimeout(timeout);
			unsubscribe();
		}

		if (exceededBudget) {
			record.status = "budget_exceeded";
			const result = await finish(
				`Token budget of $${config.budgetUsd} exceeded; task aborted. No PR opened.`,
				"budget",
			);
			await comment(`IssuePilot stopped: the token budget of $${config.budgetUsd} for this run was exceeded.`);
			return result;
		}

		const outcome = parseOutcome(lastAssistantText(session));
		const changes = await deps.git.collectChanges(worktree, base);

		if (outcome.kind === "fixed" && changes.dirty) {
			await deps.git.commitFix(worktree, config.issue, outcome.summary, base);
			if (config.gitProtocol === "https" && !process.env.GITHUB_TOKEN) {
				throw new Error("GITHUB_TOKEN is required to push over https; set it or use ISSUEPILOT_GIT_PROTOCOL=ssh");
			}
			await deps.git.pushBranch(worktree, branch, process.env.GITHUB_TOKEN ?? "", config.gitProtocol);
			const defaultBranchName = await deps.git.defaultBranch(worktree);
			const prUrl = await client.openDraftPr({
				branch,
				base: defaultBranchName,
				title: `fix: ${issue.title} (#${config.issue})`,
				body: prBody({ issue: config.issue, summary: outcome.summary, stat: changes.stat, runId: record.id }),
			});
			record.prUrl = prUrl;
			record.status = "pr_opened";
			const result = await finish(`Draft PR opened: ${prUrl}`, undefined);
			await comment(`IssuePilot opened draft PR: ${prUrl}\n\nSummary: ${outcome.summary}\n\n${changes.stat}\n\nReview required; the PR is never merged automatically.`);
			return result;
		}

		if (outcome.kind === "fixed") {
			const result = await finish("Agent reported FIXED but the worktree has no changes.", "tests_failed");
			await comment("IssuePilot stopped: it reported success but produced no changes. No PR was opened.");
			return result;
		}

		record.failureCategory = failureCategory(outcome);
		const reason = outcome.kind === "no_result" ? "agent produced no RESULT line" : outcome.reason;
		const result = await finish(`Agent could not complete the fix: ${reason}`, record.failureCategory);
		await comment(
			`IssuePilot could not fix this issue automatically. Reason: ${reason}\n\nNo PR was opened. A human can pick this up with the context above.`,
		);
		return result;
	} catch (error) {
		const message = timedOut
			? "wall-clock timeout reached; task aborted"
			: error instanceof Error
				? error.message
				: String(error);
		const result = await finish(`Worker error: ${message}`, "other");
		await comment(`IssuePilot run failed with an internal error: ${message}`);
		return result;
	} finally {
		created?.dispose();
	}
}
