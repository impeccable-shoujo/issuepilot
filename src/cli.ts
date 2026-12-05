#!/usr/bin/env node

/**
 * CLI entry point:
 * - `issuepilot run owner/repo#42` — run the fix pipeline for one issue.
 * - `issuepilot eval` — aggregate run records into quality metrics.
 * `serve` arrives in P2.
 */

import { parseIssueRef, resolveConfig } from "./config.ts";
import { renderReport, summarizeRuns } from "./eval.ts";
import { readRunRecords } from "./runs.ts";
import { runIssue } from "./worker.ts";

interface RunFlags {
	model?: string;
	budgetUsd?: number;
	timeoutMinutes?: number;
	execImage?: string;
	noComment?: boolean;
}

const USAGE = `Usage:
  issuepilot run owner/repo#42 [--model provider/model-id] [--budget-usd 0.5] [--timeout-minutes 30] [--exec-image image] [--no-comment]
  issuepilot eval [--repo owner/repo] [--model provider/model-id]

Environment:
  ISSUEPILOT_MODEL            provider/model-id (overridden by --model)
  ISSUEPILOT_API_KEY          API key for the model's provider (or use pi's stored auth)
  ISSUEPILOT_MODELS_FILE      models.json overlay defining custom providers/models
  ISSUEPILOT_THINKING         reasoning effort: minimal | low | medium | high
  ISSUEPILOT_BUDGET_USD       spend cap per run for priced models (default 0.5)
  ISSUEPILOT_BUDGET_TOKENS    token cap per run when the model has no pricing (default 100000)
  ISSUEPILOT_GITHUB_TOKEN     GitHub token for the worker (GITHUB_TOKEN also works; it is
                              scrubbed from the agent environment either way)
  ISSUEPILOT_CLEANUP_WORKTREES  set to 0 to keep worktrees of successful and
                              budget-aborted runs (failed runs always keep theirs)
  ISSUEPILOT_TIMEOUT_MINUTES  wall-clock cap per run (default 30)
  ISSUEPILOT_SUITE_TIMEOUT_MINUTES  wall-clock cap for the worker's test-suite
                              rerun before delivery (default 10)
  ISSUEPILOT_GIT_PROTOCOL     https (default) or ssh, for clone and push
  ISSUEPILOT_EXEC_IMAGE       Docker image for per-run container isolation: the
                              agent's bash tool runs inside a container built from
                              this image with the worktree mounted at /work.
                              Requires POSIX shell, git, and the repo's runtime
                              dependencies (e.g. node:24-slim + project deps)
  GITHUB_TOKEN                token used for issue comments, push, and PR creation`;

function parseRunFlags(argv: string[]): { ref: string; flags: RunFlags } | { error: string } {
	const positional = argv.filter((arg) => !arg.startsWith("--"));
	if (positional.length !== 1) {
		return { error: "expected exactly one issue reference, e.g. owner/repo#42" };
	}
	const flags: RunFlags = {};
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		const value = argv[index + 1];
		switch (arg) {
			case "--model":
				if (!value) return { error: "--model requires a value" };
				flags.model = value;
				index++;
				break;
			case "--exec-image":
				if (!value) return { error: "--exec-image requires a value" };
				flags.execImage = value;
				index++;
				break;
			case "--budget-usd": {
				const parsed = Number(value);
				if (!value || !Number.isFinite(parsed) || parsed <= 0) return { error: "--budget-usd requires a positive number" };
				flags.budgetUsd = parsed;
				index++;
				break;
			}
			case "--timeout-minutes": {
				const parsed = Number(value);
				if (!value || !Number.isFinite(parsed) || parsed <= 0) return { error: "--timeout-minutes requires a positive number" };
				flags.timeoutMinutes = parsed;
				index++;
				break;
			}
			case "--no-comment":
				flags.noComment = true;
				break;
			default:
				if (arg.startsWith("--")) return { error: `unknown flag: ${arg}` };
		}
	}
	return { ref: positional[0], flags };
}

function parseEvalFlags(argv: string[]): { repo?: string; model?: string } | { error: string } {
	const flags: { repo?: string; model?: string } = {};
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		const value = argv[index + 1];
		switch (arg) {
			case "--repo":
				if (!value) return { error: "--repo requires a value" };
				flags.repo = value;
				index++;
				break;
			case "--model":
				if (!value) return { error: "--model requires a value" };
				flags.model = value;
				index++;
				break;
			default:
				if (arg.startsWith("--")) return { error: `unknown flag: ${arg}` };
				return { error: `unexpected argument: ${arg}` };
		}
	}
	return flags;
}

/** `issuepilot eval`: fold run records into a metrics report on stdout. */
async function runEval(argv: string[]): Promise<number> {
	const parsed = parseEvalFlags(argv);
	if ("error" in parsed) {
		console.error(`error: ${parsed.error}\n\n${USAGE}`);
		return 1;
	}
	const runsDir = process.env.ISSUEPILOT_RUNS_DIR ?? "runs";
	const records = await readRunRecords(runsDir);
	const filtered = records.filter(
		(record) => (!parsed.repo || record.repo === parsed.repo) && (!parsed.model || record.model === parsed.model),
	);
	if (filtered.length === 0) {
		console.error(`[issuepilot] no run records found in ${runsDir}`);
		return 1;
	}
	console.log(renderReport(summarizeRuns(filtered)));
	return 0;
}

async function main(argv: string[]): Promise<number> {
	const [command, ...rest] = argv;
	if (command === "eval") return runEval(rest);
	if (command !== "run") {
		console.error(USAGE);
		return command === undefined || command === "--help" || command === "-h" ? 0 : 1;
	}
	const parsed = parseRunFlags(rest);
	if ("error" in parsed) {
		console.error(`error: ${parsed.error}\n\n${USAGE}`);
		return 1;
	}
	const issueRef = parseIssueRef(parsed.ref);
	if (!issueRef) {
		console.error(`error: invalid issue reference "${parsed.ref}", expected owner/repo#42\n\n${USAGE}`);
		return 1;
	}

	const config = resolveConfig({
		repo: issueRef.repo,
		issue: issueRef.issue,
		model: parsed.flags.model,
		budgetUsd: parsed.flags.budgetUsd,
		timeoutMinutes: parsed.flags.timeoutMinutes,
		execImage: parsed.flags.execImage,
		comment: !parsed.flags.noComment,
	});

	console.error(`[issuepilot] run ${config.repo}#${config.issue} model=${config.model ?? "(settings default)"} budget=$${config.budgetUsd} or ${config.budgetTokens} tokens`);
	const result = await runIssue(config);

	const { record } = result;
	console.error(`[issuepilot] status=${record.status} cost=$${record.costUsd.toFixed(4)}${record.blockedCommands.length > 0 ? ` blocked=${record.blockedCommands.length}` : ""}`);
	if (result.recordPath) console.error(`[issuepilot] run record: ${result.recordPath}`);
	if (result.prUrl) console.log(result.prUrl);
	else console.error(`[issuepilot] outcome: ${record.outcome}`);
	return record.status === "pr_opened" ? 0 : 1;
}

process.exitCode = await main(process.argv.slice(2));
