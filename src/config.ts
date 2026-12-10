/** Worker configuration, resolved from environment variables and CLI flags. */

import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { DEFAULT_REPO_MAP_MAX_CHARS } from "./repo-map.ts";

export interface RunConfig {
	/** Repository in `owner/repo` form. */
	repo: string;
	/** Issue number. */
	issue: number;
	/** Model in `provider/model-id` form. Unset: pi picks from settings/auth. */
	model: string | undefined;
	/** API key for the model's provider, passed to ModelRuntime. */
	apiKey: string | undefined;
	/** GitHub token for worker-side GitHub and git access; never passed to the agent environment. */
	githubToken: string | undefined;
	/** Path to a models.json overlay defining custom providers/models. */
	modelsFile: string | undefined;
	/** Reasoning effort for the model, when the model supports thinking. */
	thinkingLevel: "minimal" | "low" | "medium" | "high" | undefined;
	/** Spend cap in USD per run. The session is aborted when exceeded. */
	budgetUsd: number;
	/** Token cap per run, used when the model has no catalog pricing (the USD cap would be unenforceable). */
	budgetTokens: number;
	/** Wall-clock cap in minutes per run. The session is aborted when exceeded. */
	timeoutMinutes: number;
	/** Wall-clock cap in minutes for the worker's test-suite rerun before delivery. */
	suiteTimeoutMinutes: number;
	/** Optional command run in each evidence snapshot before the test suite. */
	setupCommand: string | undefined;
	/** Explicit project context file (repo-relative); unset loads nothing. Must be tracked in the target repository. */
	contextFile: string | undefined;
	/** Hard cap in characters for the project context file content. */
	contextMaxChars: number;
	/** Run-internal scratchpad (`.issuepilot/notes.md`) with read/write tools; off by default. */
	scratchpad: boolean;
	/** Deterministic repo map generated per run; off by default. */
	repoMap: boolean;
	/** Delivery mode for the repo map: lazy tool (default) or system-prompt injection (A/B variant). */
	repoMapMode: "tool" | "prompt";
	/** Cap in characters for the repo map text. */
	repoMapMaxChars: number;
	/** Directory for run records (JSON). */
	runsDir: string;
	/** Directory for task worktrees. */
	workDir: string;
	/** Remove the worktree when a run succeeds or hits a budget cap; failed runs always keep it for inspection. */
	cleanupWorktrees: boolean;
	/** Transport for GitHub git operations: https (token) or ssh (local agent keys). */
	gitProtocol: "https" | "ssh";
	/** Docker image for per-run container isolation; unset runs the agent tools on the host. */
	execImage: string | undefined;
	/** Explicit opt-in to host execution when no container image is configured. */
	allowHostExec: boolean;
	/** Post progress comments to the issue. */
	comment: boolean;
	/**
	 * Dry-run replay of a past run: pin the recorded base commit and skip all
	 * external side effects (issue comments, push, PR) so A/B comparisons are
	 * fair and leave GitHub untouched.
	 */
	replay: { of: string; baseCommit: string } | undefined;
}

export const DEFAULT_BUDGET_USD = 0.5;
export const DEFAULT_BUDGET_TOKENS = 500_000;
export const DEFAULT_TIMEOUT_MINUTES = 60;
export const DEFAULT_SUITE_TIMEOUT_MINUTES = 10;
export const DEFAULT_CONTEXT_MAX_CHARS = 8000;

function envNumber(value: string | undefined, fallback: number): number {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const THINKING_LEVELS = ["minimal", "low", "medium", "high"] as const;

/**
 * Environment keys that must never reach an agent tool, whether the tool runs
 * on the host or inside a container. Worker credentials are injected into the
 * worker's own child processes per call; filtering here keeps them out of the
 * agent's shell without deleting them from `process.env` (the long-lived
 * `serve` process needs them for every subsequent run).
 */
const AGENT_SECRET_ENV = /^(?:.*(?:_TOKEN|_KEY|_SECRET|_PASSWORD)|GITHUB_TOKEN|GH_TOKEN)$/i;

export function agentSafeEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const safe: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined && !AGENT_SECRET_ENV.test(key)) safe[key] = value;
	}
	return safe;
}

/** Validate ISSUEPILOT_THINKING (trust boundary: environment input). */
function parseThinkingLevel(value: string | undefined): "minimal" | "low" | "medium" | "high" | undefined {
	if (!value) return undefined;
	const normalized = value.trim().toLowerCase();
	return (THINKING_LEVELS as readonly string[]).includes(normalized)
		? (normalized as (typeof THINKING_LEVELS)[number])
		: undefined;
}

/** Resolve the effective config for one run. CLI flags override environment variables. */
export function resolveConfig(options: {
	repo: string;
	issue: number;
	model?: string;
	budgetUsd?: number;
	budgetTokens?: number;
	timeoutMinutes?: number;
	execImage?: string;
	allowHostExec?: boolean;
	cleanupWorktrees?: boolean;
	comment?: boolean;
	/** Override for the run-record directory (tests use a temp dir). */
	runsDir?: string;
	/** Override for the worktree root (tests use a temp dir). */
	workDir?: string;
}): RunConfig {
	const execImage = (options.execImage ?? process.env.ISSUEPILOT_EXEC_IMAGE)?.trim() || undefined;
	const allowHostExec = options.allowHostExec ?? process.env.ISSUEPILOT_ALLOW_HOST_EXEC === "1";
	if (!execImage && !allowHostExec) {
		throw new Error(
			"ISSUEPILOT_EXEC_IMAGE is required for `run`: every agent tool and evidence rerun must execute in a container. Set it, or pass --allow-host-exec to accept host execution with the worker's own file permissions.",
		);
	}
	return {
		repo: options.repo,
		issue: options.issue,
		model: options.model ?? process.env.ISSUEPILOT_MODEL,
		apiKey: process.env.ISSUEPILOT_API_KEY,
		githubToken: process.env.ISSUEPILOT_GITHUB_TOKEN ?? process.env.GITHUB_TOKEN,
		modelsFile: process.env.ISSUEPILOT_MODELS_FILE,
		thinkingLevel: parseThinkingLevel(process.env.ISSUEPILOT_THINKING),
		budgetUsd: options.budgetUsd ?? envNumber(process.env.ISSUEPILOT_BUDGET_USD, DEFAULT_BUDGET_USD),
		budgetTokens: options.budgetTokens ?? envNumber(process.env.ISSUEPILOT_BUDGET_TOKENS, DEFAULT_BUDGET_TOKENS),
		timeoutMinutes: options.timeoutMinutes ?? envNumber(process.env.ISSUEPILOT_TIMEOUT_MINUTES, DEFAULT_TIMEOUT_MINUTES),
		suiteTimeoutMinutes: envNumber(process.env.ISSUEPILOT_SUITE_TIMEOUT_MINUTES, DEFAULT_SUITE_TIMEOUT_MINUTES),
		setupCommand: process.env.ISSUEPILOT_SETUP_COMMAND,
		contextFile: process.env.ISSUEPILOT_CONTEXT_FILE?.trim() || undefined,
		contextMaxChars: envNumber(process.env.ISSUEPILOT_CONTEXT_MAX_CHARS, DEFAULT_CONTEXT_MAX_CHARS),
		scratchpad: process.env.ISSUEPILOT_SCRATCHPAD === "1",
		repoMap: process.env.ISSUEPILOT_REPO_MAP === "1",
		repoMapMode: process.env.ISSUEPILOT_REPO_MAP_MODE === "prompt" ? "prompt" : "tool",
		repoMapMaxChars: envNumber(process.env.ISSUEPILOT_REPO_MAP_MAX_CHARS, DEFAULT_REPO_MAP_MAX_CHARS),
		runsDir: options.runsDir ?? process.env.ISSUEPILOT_RUNS_DIR ?? "runs",
		workDir: options.workDir ?? process.env.ISSUEPILOT_WORK_DIR ?? "work",
		cleanupWorktrees: options.cleanupWorktrees ?? process.env.ISSUEPILOT_CLEANUP_WORKTREES !== "0",
		gitProtocol: process.env.ISSUEPILOT_GIT_PROTOCOL === "ssh" ? "ssh" : "https",
		execImage,
		allowHostExec,
		comment: options.comment ?? process.env.ISSUEPILOT_COMMENT !== "0",
		replay: undefined,
	};
}

/** Parse an `owner/repo#42` issue reference. Returns null when malformed. */
export function parseIssueRef(ref: string): { repo: string; issue: number } | null {
	const match = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(ref.trim());
	if (!match) return null;
	return { repo: match[1], issue: Number(match[2]) };
}

/** Configuration for `issuepilot serve`, resolved from environment variables and CLI flags. */
export interface ServeConfig {
	/** TCP port for the webhook server. */
	port: number;
	/** Webhook secret; deliveries are HMAC-verified against it. The trust anchor of the trigger. */
	secret: string;
	/** Issue label that triggers a fix run. */
	triggerLabel: string;
	/** Docker image for per-run isolation; undefined when host execution is explicitly opted in. */
	execImage: string | undefined;
	/** Explicit opt-in to run agent tools on the server host (safe when the server itself is a container). */
	allowHostExec: boolean;
	/** Repositories allowed to trigger a run; undefined means no restriction. */
	allowedRepos: readonly string[] | undefined;
}

/**
 * Load a `.env` file when present. Variables already set in the environment
 * are never overridden, and blank values stay unset, so a template `.env`
 * with empty placeholders does not shadow real configuration.
 */
export function loadDotEnv(path = ".env"): void {
	if (!existsSync(path)) return;
	const parsed = parseEnv(readFileSync(path, "utf8"));
	for (const [key, value] of Object.entries(parsed)) {
		if (value !== "" && process.env[key] === undefined) process.env[key] = value;
	}
}

/** Resolve the effective `serve` config. CLI flags override environment variables. */
export function resolveServeConfig(
	options: { port?: number; label?: string; execImage?: string; allowHostExec?: boolean } = {},
): ServeConfig | { error: string } {
	const secret = process.env.ISSUEPILOT_WEBHOOK_SECRET?.trim();
	if (!secret) {
		return { error: "ISSUEPILOT_WEBHOOK_SECRET is required for `serve`: webhook deliveries are HMAC-verified against it" };
	}
	const execImage = (options.execImage ?? process.env.ISSUEPILOT_EXEC_IMAGE)?.trim() || undefined;
	const allowHostExec = options.allowHostExec ?? process.env.ISSUEPILOT_ALLOW_HOST_EXEC === "1";
	if (!execImage && !allowHostExec) {
		return {
			error:
				"ISSUEPILOT_EXEC_IMAGE is required for `serve` unless ISSUEPILOT_ALLOW_HOST_EXEC=1 is set explicitly (only safe when the server itself runs in a container)",
		};
	}
	const port = options.port ?? envNumber(process.env.ISSUEPILOT_WEBHOOK_PORT, 8080);
	const triggerLabel = options.label ?? process.env.ISSUEPILOT_TRIGGER_LABEL ?? "issuepilot";
	const rawRepos = process.env.ISSUEPILOT_ALLOWED_REPOS?.split(",")
		.map((repo) => repo.trim())
		.filter((repo) => repo.length > 0);
	if (rawRepos?.some((repo) => !/^[\w.-]+\/[\w.-]+$/.test(repo))) {
		return { error: "ISSUEPILOT_ALLOWED_REPOS must be a comma-separated list of owner/repo values" };
	}
	return { port, secret, triggerLabel, execImage, allowHostExec, allowedRepos: rawRepos };
}
