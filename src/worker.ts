/**
 * Worker: the task pipeline for one issue — fetch issue, clone a clean copy,
 * run a fix agent session under budget and safety gates, then deliver:
 * branch push, draft PR, and issue comments. Never pushes to the default
 * branch, never merges.
 */

import { rm } from "node:fs/promises";
import { relative, sep } from "node:path";
import { buildIssueMessage } from "./agent/prompt.ts";
import { resetScratchpad, scratchpadChars } from "./agent/scratchpad.ts";
import { type ContainerRuntime, createFixSession } from "./agent/session.ts";
import { type CommandRunner, containerCommandRunner, hostCommandRunner } from "./command-run.ts";
import type { RunConfig } from "./config.ts";
import { type RunningContainer, startContainer } from "./container.ts";
import type { ContextFileResult } from "./context-file.ts";
import { contextFileText, loadContextFile, logContextFileResult } from "./context-file.ts";
import { checkDiffSurface } from "./diffguard.ts";
import {
	addedFiles,
	applyAgentChanges,
	captureBase,
	cloneRepo,
	collectChanges,
	commitFix,
	createEvidenceTrees,
	createFixBranch,
	createTrustedWorktree,
	defaultBranch,
	disposeEvidenceTrees,
	fetchCommit,
	githubRemoteUrl,
	headCommit,
	pushBranch,
} from "./git.ts";
import { GitHubClient, ghExec, prBody, renderComments } from "./github/api.ts";
import { type AgentOutcome, parseOutcome } from "./outcome.ts";
import type { RepoMap } from "./repo-map.ts";
import { generateRepoMap } from "./repo-map.ts";
import { type ReproVerification, verifyReproduction } from "./repro.ts";
import { type FailureCategory, makeRunId, type RunRecord, writeRunRecord } from "./runs.ts";
import type { SafetyGateState } from "./safety/extension.ts";
import { type SuiteVerification, verifySuite } from "./suite.ts";
import { estimateCostUsd, type TokenRates, totalTokens, type UsageMessage, UsageTracker } from "./usage.ts";

/** The outcome the worker parses from the agent's final RESULT line; see outcome.ts. */
export type { AgentOutcome };
export { parseOutcome };

/** The message shape the worker reads from a session; structural so tests can inject fakes. */
export interface WorkerMessage extends UsageMessage {
	content?: string | ReadonlyArray<{ type: string; text?: string; name?: string }>;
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
	/** Catalog rates for the model in use, $/Mtok; undefined when the model has no pricing. */
	rates: TokenRates | undefined;
	dispose: () => void;
}

export interface WorkerDeps {
	/** GitHub client factory; injectable so tests run without gh. The token is held by the worker only. */
	createGithubClient: (repo: string, token: string | undefined) => Pick<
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
		/** Fresh clone at the base commit; the worktree the worker trusts. */
		createTrustedWorktree: typeof createTrustedWorktree;
		/** Copy only file content from the agent worktree into the trusted clone. */
		applyAgentChanges: typeof applyAgentChanges;
		/** Current HEAD, compared before push to detect a rewritten commit. */
		headCommit: typeof headCommit;
		/** Files added on HEAD relative to base, used by the suite guard. */
		addedFiles: typeof addedFiles;
		/** Disposable fix/base snapshots for evidence reruns. */
		createEvidenceTrees: typeof createEvidenceTrees;
		disposeEvidenceTrees: typeof disposeEvidenceTrees;
		/** Fetch and check out a historical baseline for `replay`. */
		fetchCommit: typeof fetchCommit;
	};
	/** Worker-side reproduction rerun; injectable so tests run without git or node scripts. */
	verifyReproduction: (options: Parameters<typeof verifyReproduction>[0]) => Promise<ReproVerification>;
	/** Worker-side test-suite rerun before delivery; injectable so tests run without npm. */
	verifySuite: (options: Parameters<typeof verifySuite>[0]) => Promise<SuiteVerification>;
	/** Worktree removal; injectable so tests can assert cleanup without touching the filesystem. */
	removeWorktree: (path: string) => Promise<void>;
	/** Per-run container lifecycle (ISSUEPILOT_EXEC_IMAGE); injectable so tests never touch docker. */
	startContainer: (options: { image: string; name: string; worktree: string }) => Promise<RunningContainer>;
	stopContainer: (container: RunningContainer) => Promise<void>;
	createSession: (options: {
		cwd: string;
		config: RunConfig;
		gateState: SafetyGateState;
		containerRuntime?: ContainerRuntime;
		/** Prompt-ready project-context block; unset embeds nothing. */
		projectContext?: string;
		/** Pre-generated repo map; delivered per config.repoMapMode. */
		repoMap?: RepoMap;
	}) => Promise<CreatedSession>;
	/** Explicit context-file loader; injectable so tests run without git. */
	loadContextFile: typeof loadContextFile;
	/** Repo-map generator; injectable so tests run without git. */
	generateRepoMap: typeof generateRepoMap;
	now: () => number;
	randomId: () => string;
}

export interface WorkerResult {
	record: RunRecord;
	recordPath: string | undefined;
	prUrl: string | undefined;
}

export const DEFAULT_DEPS: WorkerDeps = {
	createGithubClient: (repo, token) => new GitHubClient(repo, ghExec(token)),
	git: {
		cloneRepo,
		captureBase,
		createFixBranch,
		collectChanges,
		commitFix,
		pushBranch,
		defaultBranch,
		createTrustedWorktree,
		applyAgentChanges,
		headCommit,
		addedFiles,
		createEvidenceTrees,
		disposeEvidenceTrees,
		fetchCommit,
	},
	verifyReproduction,
	verifySuite,
	removeWorktree: (path) => rm(path, { recursive: true, force: true }),
	startContainer,
	stopContainer: (container) => container.stop(),
	createSession: createFixSession,
	loadContextFile,
	generateRepoMap,
	now: () => Date.now(),
	randomId: () => Math.random().toString(36).slice(2, 8),
};

/** Last assistant message's text: the RESULT line lives there. */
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
	if (outcome.kind === "blocked") return outcome.category;
	return "other";
}

/**
 * Tool calls counted for the run record's A/B decomposition metrics: the
 * exploration tools (read/grep/bash) plus the memory tools. scratchpad_read
 * and scratchpad_write fold into one `scratchpad` key; other tools are not
 * recorded.
 */
function countToolCalls(messages: readonly WorkerMessage[]): RunRecord["toolCalls"] {
	const counts: NonNullable<RunRecord["toolCalls"]> = {};
	for (const message of messages) {
		if (message.role !== "assistant" || !message.content || typeof message.content === "string") continue;
		for (const block of message.content) {
			if (block.type !== "toolCall") continue;
			const name =
				block.name === "scratchpad_read" || block.name === "scratchpad_write"
					? "scratchpad"
					: (block.name as "read" | "grep" | "bash" | "repo_map" | undefined);
			if (name !== "read" && name !== "grep" && name !== "bash" && name !== "repo_map" && name !== "scratchpad") continue;
			counts[name] = (counts[name] ?? 0) + 1;
		}
	}
	return counts;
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
	const client = deps.createGithubClient(config.repo, config.githubToken);
	const runId = makeRunId(new Date(), config.issue);
	const gateState: SafetyGateState = { blocked: [] };
	const startedAt = deps.now();
	// One wall-clock budget covers the whole pipeline, not just the agent
	// session: clone, evidence reruns, push, and PR creation all count.
	const deadline = Date.now() + config.timeoutMinutes * 60 * 1000;
	const remainingMs = (): number => deadline - Date.now();
	let exceededBudget = false;
	let timedOut = false;
	let created: CreatedSession | undefined;
	let container: RunningContainer | undefined;
	const tracker = new UsageTracker();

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
		reproEvidence: undefined,
		suiteEvidence: undefined,
		baseCommit: undefined,
		branch: undefined,
		diffStat: undefined,
		replayOf: config.replay?.of,
		containerImage: undefined,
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
		const totals = tracker.update(created?.session.state.messages ?? []);
		// Worker-computed spend when the model has pricing; the provider-reported
		// sum is only a cross-check fallback for the record.
		record.costUsd = created?.rates ? estimateCostUsd(totals, created.rates) : totals.costUsd;
		record.tokens = { input: totals.input, output: totals.output, cacheRead: totals.cacheRead, cacheWrite: totals.cacheWrite };
		record.blockedCommands = gateState.blocked;
		// Memory-feature attribution fields, written only when enabled so the
		// default-off record shape stays unchanged.
		if (config.scratchpad) record.scratchpadChars = await scratchpadChars(worktree);
		if (config.scratchpad || config.contextFile || config.repoMap) record.toolCalls = countToolCalls(created?.session.state.messages ?? []);
		// A full disk or a broken runs dir must not erase the failure comment and
		// the verdict: log it and return the in-memory record.
		let recordPath: string | undefined;
		try {
			recordPath = await writeRunRecord(config.runsDir, record);
		} catch (error) {
			console.error(`[issuepilot] failed to write run record: ${error instanceof Error ? error.message : error}`);
		}
		return { record, recordPath, prUrl: record.prUrl };
	};

	/** Stop before delivery when the global deadline has passed. */
	const stopForTimeout = async (outcome: string, body: string): Promise<WorkerResult> => {
		timedOut = true;
		const result = await finish(outcome, "budget");
		await comment(body);
		return result;
	};

	// Claim the issue: self-assign plus a plan comment, so taking the job is visible.
	// Assignment failure must not abort the run. A replay never touches GitHub.
	if (!config.replay) {
		try {
			await client.assignToIssue(config.issue, await client.selfLogin());
		} catch (error) {
			console.error(`[issuepilot] failed to self-assign issue: ${error instanceof Error ? error.message : error}`);
		}
	}
	await comment(
		`IssuePilot claimed this issue (run \`${record.id}\`).\n\nPlan:\n${CLAIM_PLAN}\n\nA draft PR or a failure report will follow in this thread.`,
	);

	const worktree = `${config.workDir}/${record.id}`;
	const trustedWorktree = `${worktree}-trusted`;
	let trustedCreated = false;
	let evidenceRoot: string | undefined;
	try {
		const issue = await client.getIssue(config.issue);
		await deps.git.cloneRepo(config.repo, worktree, {
			token: config.githubToken,
			protocol: config.gitProtocol,
			timeoutMs: Math.max(1, remainingMs()),
		});
		if (config.replay) {
			// A/B fairness: the original run's exact base commit, not today's
			// default branch. Fetch by SHA works past the clone's shallow depth.
			await deps.git.fetchCommit(worktree, config.replay.baseCommit, {
				token: config.githubToken,
				protocol: config.gitProtocol,
				timeoutMs: Math.max(1, remainingMs()),
			});
		}
		// Deterministic branch name: a rerun force-updates the same remote
		// branch (and its open PR) instead of leaving dead branches behind.
		const branch = `issuepilot/issue-${config.issue}`;
		record.branch = branch;
		await deps.git.createFixBranch(worktree, branch);
		const base = await deps.git.captureBase(worktree);
		record.baseCommit = base;

		// Explicit project context (ISSUEPILOT_CONTEXT_FILE): one tracked,
		// human-maintained file from the clone, embedded as untrusted data.
		// Unset loads nothing and stays silent; configured-but-missing and
		// configured-but-untracked both warn, or phase 1 would "work" while
		// never loading anything.
		let contextResult: ContextFileResult | undefined;
		if (config.contextFile) {
			contextResult = await deps.loadContextFile({ worktree, path: config.contextFile, maxChars: config.contextMaxChars });
			logContextFileResult(contextResult);
			if (contextResult.status === "loaded") record.contextFileChars = contextResult.chars;
		}

		// Repo map (ISSUEPILOT_REPO_MAP): generated fresh from this run's base
		// commit — for replays that is the recorded original base, so both sides
		// of an A/B see the same map. Generation is fail-open; a failure only
		// logs and the run continues without a map.
		let repoMap: RepoMap | undefined;
		if (config.repoMap) {
			try {
				repoMap = await deps.generateRepoMap({ cwd: worktree, repo: config.repo, baseCommit: base, maxChars: config.repoMapMaxChars });
			} catch (error) {
				console.error(`[issuepilot] repo map generation failed; continuing without it: ${error instanceof Error ? error.message : error}`);
			}
			if (repoMap) {
				record.repoMapMode = config.repoMapMode;
				record.repoMapChars = repoMap.fileCount > 0 ? repoMap.text.length : 0;
				if (repoMap.fileCount === 0) {
					console.error("[issuepilot] repo map: no tracked files found; continuing without it");
				} else {
					console.error(`[issuepilot] repo map: ${repoMap.fileCount} tracked files, ${repoMap.text.length} chars (${config.repoMapMode} mode)`);
				}
			}
		}

		// Per-task container isolation: when configured, every tool the session
		// runs — bash, read, edit, write, grep — executes inside a dedicated
		// container with the worktree mounted; the safety gate stays on as a
		// second layer, and the repro/suite reruns run in the container too.
		if (config.execImage) {
			container = await deps.startContainer({ image: config.execImage, name: `issuepilot-${record.id}`, worktree });
			record.containerImage = config.execImage;
		}
		const containerRuntime: ContainerRuntime | undefined = container
			? { exec: container.exec, run: container.run, searchTool: container.searchTool }
			: undefined;

		// The scratchpad is run-internal: a fresh clone already starts without
		// the notes file, the removal is the belt to that suspenders.
		if (config.scratchpad) await resetScratchpad(worktree);
		const { session, dispose, rates } = await deps.createSession({
			cwd: worktree,
			config,
			gateState,
			containerRuntime,
			projectContext: contextFileText(contextResult),
			repoMap,
		});
		created = { session, rates, dispose };

		const timeout = setTimeout(() => {
			timedOut = true;
			void session.abort();
		}, Math.max(1, remainingMs()));
		const unsubscribe = session.subscribe(() => {
			if (exceededBudget) return;
			const totals = tracker.update(session.state.messages);
			// Priced models gate on worker-computed USD spend; without pricing the
			// USD cap is unenforceable, so a raw token cap takes over.
			const overBudget = created?.rates
				? estimateCostUsd(totals, created.rates) > config.budgetUsd
				: totalTokens(totals) > config.budgetTokens;
			if (!overBudget) return;
			exceededBudget = true;
			console.error(`[issuepilot] ${created?.rates ? `$${config.budgetUsd}` : `${config.budgetTokens}-token`} budget exceeded, aborting`);
			void session.abort();
		});

		try {
			// The issue is untrusted input and travels as the first user message;
			// the system prompt stays issue-free and stable across runs.
			await session.prompt(buildIssueMessage({ repo: config.repo, number: issue.number, title: issue.title, body: issue.body, comments: renderComments(issue) }));
		} finally {
			clearTimeout(timeout);
			unsubscribe();
		}

		if (exceededBudget) {
			record.status = "budget_exceeded";
			const cap = created?.rates
				? `$${config.budgetUsd} spend cap`
				: `${config.budgetTokens}-token cap (no catalog pricing for ${config.model ?? "the model"})`;
			const result = await finish(`Budget exceeded (${cap}); task aborted. No PR opened.`, "budget");
			await comment(`IssuePilot stopped: the run's budget (${cap}) was exceeded.`);
			return result;
		}

		// abort() may resolve prompt() instead of rejecting it; a timed-out run
		// must never reach the delivery path, whatever the final message says.
		if (timedOut) {
			const result = await finish("Wall-clock timeout reached; task aborted. No PR opened.", "budget");
			await comment("IssuePilot stopped: the run's wall-clock cap was reached before the agent finished. No PR was opened.");
			return result;
		}

		const outcome = parseOutcome(lastAssistantText(session));

		if (outcome.kind !== "fixed") {
			record.failureCategory = failureCategory(outcome);
			const reason = outcome.kind === "no_result" ? "agent produced no RESULT line" : outcome.reason;
			const result = await finish(`Agent could not complete the fix: ${reason}`, record.failureCategory);
			await comment(
				`IssuePilot could not fix this issue automatically. Reason: ${reason}\n\nNo PR was opened. A human can pick this up with the context above.`,
			);
			return result;
		}

		if (remainingMs() <= 0) {
			return stopForTimeout(
				"Wall-clock timeout reached before building the trusted clone; no PR opened.",
				"IssuePilot stopped: the run's wall-clock cap was reached before delivery. No PR was opened.",
			);
		}

		// The agent's worktree — including its .git — is untrusted. Freeze it,
		// then build a fresh clone at the base commit and copy only file content
		// across. Commits, evidence runs, and the push happen in the trusted copy,
		// so hooks, config rewrites, and index games cannot reach the host git.
		if (container) {
			await deps.stopContainer(container);
			container = undefined;
		}
		await deps.git.createTrustedWorktree({
			repo: config.repo,
			targetWorktree: trustedWorktree,
			base,
			branch,
			token: config.githubToken,
			protocol: config.gitProtocol,
			timeoutMs: Math.max(1, remainingMs()),
		});
		trustedCreated = true;
		await deps.git.applyAgentChanges({ sourceWorktree: worktree, targetWorktree: trustedWorktree, base });

		const changes = await deps.git.collectChanges(trustedWorktree, base);
		record.diffStat = changes.stat;
		if (!changes.dirty) {
			const result = await finish("Agent reported FIXED but the worktree has no changes.", "no_changes");
			await comment("IssuePilot stopped: it reported success but produced no changes. No PR was opened.");
			return result;
		}

		const fixCommit = await deps.git.commitFix(trustedWorktree, config.issue, outcome.summary, base);
		// Change-surface guard: a fix too large to review is a design problem,
		// not a mechanical repair.
		const surface = checkDiffSurface(changes.stat);
		if (!surface.ok) {
			const result = await finish(`Diff guard rejected: ${surface.reason}. No PR opened.`, "diff_too_large");
			await comment(
				`IssuePilot stopped: the change surface is too large for a mechanical fix (${surface.reason}). A human needs to design the approach.\n\nNo PR was opened. The work is on branch \`${branch}\` if a human wants to pick it up.`,
			);
			return result;
		}
		if (remainingMs() <= 0) {
			return stopForTimeout(
				"Wall-clock timeout reached before evidence reruns; no PR opened.",
				"IssuePilot stopped: the run's wall-clock cap was reached before verification completed. No PR was opened.",
			);
		}

		// Evidence runs in disposable fix/base snapshots that carry no `.git`, so a
		// repro or suite script cannot rewrite the trusted repository or leave
		// side effects behind for a later checkout.
		const evidence = await deps.git.createEvidenceTrees(trustedWorktree, base);
		evidenceRoot = evidence.root;
		if (config.execImage) {
			container = await deps.startContainer({
				image: config.execImage,
				name: `issuepilot-${record.id}-verify`,
				worktree: evidence.root,
			});
		}
		const containerDir = (dir: string): string => `/work/${relative(evidence.root, dir).split(sep).join("/")}`;
		const runFor = (dir: string): CommandRunner =>
			container ? containerCommandRunner(container.run, containerDir(dir)) : hostCommandRunner(dir);
		const added = await deps.git.addedFiles(trustedWorktree, base);

		// Evidence is enforced by rerunning the repro, not by trusting the agent:
		// it must fail against the base commit and pass on the fix.
		const repro = await deps.verifyReproduction({
			fixTree: evidence.fixTree,
			baseTree: evidence.baseTree,
			runFor,
			timeoutMs: Math.max(1, Math.min(120_000, remainingMs())),
		});
		if (!repro.ok) {
			const result = await finish(`Reproduction evidence rejected: ${repro.reason}. No PR opened.`, "no_reproduction_evidence");
			await comment(
				`IssuePilot stopped: the reproduction evidence was rejected.\n\n${repro.reason}\n\nNo PR was opened. The work is on branch \`${branch}\` if a human wants to pick it up.`,
			);
			return result;
		}
		record.reproEvidence = repro.evidence;
		// Full-suite evidence is enforced by a worker rerun too: a suite that
		// passed at base and fails on the fix blocks the PR; a suite already
		// red at base is recorded as pre-existing, not this fix's fault.
		const suite = await deps.verifySuite({
			fixTree: evidence.fixTree,
			baseTree: evidence.baseTree,
			timeoutMs: Math.max(1, Math.min(config.suiteTimeoutMinutes * 60 * 1000, remainingMs())),
			runFor,
			addedFiles: added,
			setupCommand: config.setupCommand,
		});
		if (!suite.ok) {
			const result = await finish(`Test suite rejected: ${suite.reason}`, suite.category);
			await comment(
				`IssuePilot stopped: the project test suite did not pass on the fix.\n\n${suite.reason}\n\nNo PR was opened. The work is on branch \`${branch}\` if a human wants to pick it up.`,
			);
			return result;
		}
		record.suiteEvidence = suite.evidence ?? undefined;
		// Evidence scripts run in a container with the trusted worktree mounted and
		// could rewrite the commit after the change-surface guard ran. Push only
		// the commit that was guarded and verified.
		const headAfterEvidence = await deps.git.headCommit(trustedWorktree);
		if (headAfterEvidence !== fixCommit) {
			throw new Error("trusted worktree commit changed while evidence ran; refusing to push an unverified change");
		}
		if (remainingMs() <= 0) {
			return stopForTimeout(
				"Wall-clock timeout reached before pushing the fix; no PR opened.",
				"IssuePilot stopped: the run's wall-clock cap was reached before the fix was pushed. No PR was opened.",
			);
		}
		if (config.replay) {
			// The gates all passed; the verdict is comparable to a real run's
			// pr_opened, but nothing is pushed, commented on, or opened.
			record.status = "pr_opened";
			const result = await finish(
				"Replay verdict: fix passed all gates and would open a draft PR (dry run; no PR opened).",
				undefined,
			);
			return result;
		}
		if (config.gitProtocol === "https" && !config.githubToken) {
			throw new Error("GITHUB_TOKEN is required to push over https; set it or use ISSUEPILOT_GIT_PROTOCOL=ssh");
		}
		await deps.git.pushBranch(
			trustedWorktree,
			branch,
			config.githubToken ?? "",
			config.gitProtocol,
			githubRemoteUrl(config.repo, config.gitProtocol),
			Math.max(1, remainingMs()),
		);
		const defaultBranchName = await deps.git.defaultBranch(trustedWorktree);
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
	} catch (error) {
		const expired = timedOut || Date.now() >= deadline;
		const message = expired
			? "wall-clock timeout reached; task aborted"
			: error instanceof Error
				? error.message
				: String(error);
		// Everything reaching this handler is worker plumbing (clone, push, gh)
		// or a wall-clock abort — never an agent-capability signal.
		const result = await finish(`Worker error: ${message}`, expired ? "budget" : "infra_error");
		await comment(`IssuePilot run failed with an internal error: ${message}`);
		return result;
	} finally {
		created?.dispose();
		// The container must go down whatever happened; its worktree mount dies with it.
		if (container) await deps.stopContainer(container).catch(() => undefined);
		// Evidence snapshots are disposable even when the run fails.
		if (evidenceRoot && trustedCreated) {
			await deps.git.disposeEvidenceTrees(trustedWorktree, evidenceRoot).catch((error: unknown) => {
				console.error(`[issuepilot] failed to remove evidence snapshots: ${error instanceof Error ? error.message : error}`);
			});
		}
		// Failed runs keep their worktree for a human to pick up; successful and
		// budget-aborted runs clean up when configured.
		if (config.cleanupWorktrees && record.status !== "failed") {
			const worktrees = trustedCreated ? [worktree, trustedWorktree] : [worktree];
			for (const dir of worktrees) {
				await deps.removeWorktree(dir).catch((error: unknown) => {
					console.error(`[issuepilot] failed to remove worktree: ${error instanceof Error ? error.message : error}`);
				});
			}
		}
	}
}
