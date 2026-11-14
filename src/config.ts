/** Worker configuration, resolved from environment variables and CLI flags. */

export interface RunConfig {
	/** Repository in `owner/repo` form. */
	repo: string;
	/** Issue number. */
	issue: number;
	/** Model in `provider/model-id` form. Unset: pi picks from settings/auth. */
	model: string | undefined;
	/** API key for the model's provider, passed to ModelRuntime. */
	apiKey: string | undefined;
	/** Spend cap in USD per run. The session is aborted when exceeded. */
	budgetUsd: number;
	/** Wall-clock cap in minutes per run. The session is aborted when exceeded. */
	timeoutMinutes: number;
	/** Directory for run records (JSON). */
	runsDir: string;
	/** Directory for task worktrees. */
	workDir: string;
	/** Post progress comments to the issue. */
	comment: boolean;
}

export const DEFAULT_BUDGET_USD = 0.5;
export const DEFAULT_TIMEOUT_MINUTES = 30;

function envNumber(value: string | undefined, fallback: number): number {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Resolve the effective config for one run. CLI flags override environment variables. */
export function resolveConfig(options: {
	repo: string;
	issue: number;
	model?: string;
	budgetUsd?: number;
	timeoutMinutes?: number;
	comment?: boolean;
}): RunConfig {
	return {
		repo: options.repo,
		issue: options.issue,
		model: options.model ?? process.env.ISSUEPILOT_MODEL,
		apiKey: process.env.ISSUEPILOT_API_KEY,
		budgetUsd: options.budgetUsd ?? envNumber(process.env.ISSUEPILOT_BUDGET_USD, DEFAULT_BUDGET_USD),
		timeoutMinutes: options.timeoutMinutes ?? envNumber(process.env.ISSUEPILOT_TIMEOUT_MINUTES, DEFAULT_TIMEOUT_MINUTES),
		runsDir: process.env.ISSUEPILOT_RUNS_DIR ?? "runs",
		workDir: process.env.ISSUEPILOT_WORK_DIR ?? "work",
		comment: options.comment ?? process.env.ISSUEPILOT_COMMENT !== "0",
	};
}

/** Parse an `owner/repo#42` issue reference. Returns null when malformed. */
export function parseIssueRef(ref: string): { repo: string; issue: number } | null {
	const match = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(ref.trim());
	if (!match) return null;
	return { repo: match[1], issue: Number(match[2]) };
}
