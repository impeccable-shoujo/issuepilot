#!/usr/bin/env node

/**
 * CLI entry point:
 * - `issuepilot run owner/repo#42` — run the fix pipeline for one issue.
 * - `issuepilot serve` — webhook listener: labeled issues feed the pipeline.
 * - `issuepilot eval` — aggregate run records into quality metrics.
 * - `issuepilot replay <run-id>` — dry-run a past run at its recorded base commit.
 */

import { loadDotEnv, parseIssueRef, resolveConfig, resolveServeConfig } from "./config.ts";
import { filterRunRecords, parseSinceDate, renderReport, summarizeRuns } from "./eval.ts";
import { findRunRecord, renderReplayReport, validRunId } from "./replay.ts";
import { readRunRecords } from "./runs.ts";
import { startServe } from "./serve.ts";
import { runIssue } from "./worker.ts";

interface RunFlags {
	model?: string;
	budgetUsd?: number;
	timeoutMinutes?: number;
	execImage?: string;
	allowHostExec?: boolean;
	noComment?: boolean;
}

const USAGE = `Usage:
  issuepilot run owner/repo#42 [--model provider/model-id] [--budget-usd 0.5] [--timeout-minutes 60] [--exec-image image] [--allow-host-exec] [--no-comment]
  issuepilot serve [--port 8080] [--label issuepilot] [--exec-image image] [--allow-host-exec]
  issuepilot eval [--repo owner/repo] [--model provider/model-id] [--since YYYY-MM-DD] [--include-replay]
  issuepilot replay <run-id> [--model provider/model-id] [--budget-usd 0.5] [--timeout-minutes 60] [--exec-image image] [--allow-host-exec]

Environment:
  ISSUEPILOT_MODEL            provider/model-id (overridden by --model)
  ISSUEPILOT_API_KEY          API key for the model's provider (or use pi's stored auth)
  ISSUEPILOT_MODELS_FILE      models.json overlay defining custom providers/models
  ISSUEPILOT_THINKING         reasoning effort: minimal | low | medium | high
  ISSUEPILOT_BUDGET_USD       spend cap per run for priced models (default 0.5)
  ISSUEPILOT_BUDGET_TOKENS    token cap per run when the model has no pricing (default 500000)
  ISSUEPILOT_GITHUB_TOKEN     GitHub token for the worker (GITHUB_TOKEN also works; it is
                              filtered from every agent tool environment)
  ISSUEPILOT_CLEANUP_WORKTREES  set to 0 to keep worktrees of successful and
                              budget-aborted runs (failed runs always keep theirs)
  ISSUEPILOT_TIMEOUT_MINUTES  wall-clock cap per run (default 60)
  ISSUEPILOT_SUITE_TIMEOUT_MINUTES  wall-clock cap for the worker's test-suite
                              rerun before delivery (default 10)
  ISSUEPILOT_TEST_COMMAND     explicit suite command (default: auto-detect)
  ISSUEPILOT_SETUP_COMMAND    setup command run in each evidence snapshot
                              before the suite (e.g. "npm ci")
  ISSUEPILOT_CONTEXT_FILE     explicit project context file, repo-relative
                              (e.g. .issuepilot/context.md); must be tracked
                              in the target repository, embedded as data
  ISSUEPILOT_CONTEXT_MAX_CHARS  character cap for the context file (default 8000)
  ISSUEPILOT_SCRATCHPAD      set to 1 to give the agent a run-internal
                              scratchpad (.issuepilot/notes.md) that survives
                              compaction and is never committed
  ISSUEPILOT_REPO_MAP        set to 1 to generate a deterministic, path-level
                              repo map per run (lazy repo_map tool, default off)
  ISSUEPILOT_REPO_MAP_MODE   tool (default) or prompt (system-prompt injection;
                              A/B variant)
  ISSUEPILOT_REPO_MAP_MAX_CHARS  character cap for the map text (default 6000)
  ISSUEPILOT_COMMENT          set to 0 to stop posting progress comments
  ISSUEPILOT_GIT_PROTOCOL     https (default) or ssh, for clone and push
  ISSUEPILOT_EXEC_IMAGE       Docker image for per-run container isolation: the
                              agent's tools run inside a container built from
                              this image with the worktree mounted at /work.
                              Required for \`run\` (and for \`serve\`); requires
                              POSIX shell, git, and the repo's runtime
                              dependencies (e.g. node:24-slim + project deps)
  ISSUEPILOT_ALLOW_HOST_EXEC  set to 1 to allow \`run\` without a container image
                              (untrusted issue content then runs as the worker user)
  ISSUEPILOT_SHELL_PATH       explicit bash.exe for host-mode commands on Windows
                              (auto-detected Git Bash otherwise)
  ISSUEPILOT_WEBHOOK_SECRET   required for \`serve\`: webhook deliveries are
                              HMAC-verified against this shared secret
  ISSUEPILOT_WEBHOOK_PORT     port for \`serve\` (default 8080)
  ISSUEPILOT_TRIGGER_LABEL    issue label that triggers a run in \`serve\`
                              (default: issuepilot)
  GITHUB_TOKEN                token used for issue comments, push, and PR creation`;

const VALUE_FLAGS = new Set(["--model", "--exec-image", "--budget-usd", "--timeout-minutes"]);

/**
 * Positional arguments only, skipping values consumed by known value-taking
 * flags. A plain `!arg.startsWith("--")` filter would treat `provider/model`
 * in `--model provider/model` as a second positional argument.
 */
function positionalArgs(argv: string[], valueFlags: ReadonlySet<string> = VALUE_FLAGS): string[] {
	const positional: string[] = [];
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg.startsWith("--")) {
			if (valueFlags.has(arg)) index++;
			continue;
		}
		positional.push(arg);
	}
	return positional;
}

function parseRunFlags(argv: string[]): { ref: string; flags: RunFlags } | { error: string } {
	const positional = positionalArgs(argv);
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
			case "--allow-host-exec":
				flags.allowHostExec = true;
				break;
			default:
				if (arg.startsWith("--")) return { error: `unknown flag: ${arg}` };
		}
	}
	return { ref: positional[0], flags };
}

function parseEvalFlags(argv: string[]): { repo?: string; model?: string; since?: number; includeReplay?: boolean } | { error: string } {
	const flags: { repo?: string; model?: string; since?: number; includeReplay?: boolean } = {};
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
			case "--since": {
				const since = value ? parseSinceDate(value) : undefined;
				if (since === undefined) return { error: "--since requires a valid YYYY-MM-DD date" };
				flags.since = since;
				index++;
				break;
			}
			case "--include-replay":
				flags.includeReplay = true;
				break;
			default:
				if (arg.startsWith("--")) return { error: `unknown flag: ${arg}` };
				return { error: `unexpected argument: ${arg}` };
		}
	}
	return flags;
}

function parseServeFlags(
	argv: string[],
): { port?: number; label?: string; execImage?: string; allowHostExec?: boolean } | { error: string } {
	const flags: { port?: number; label?: string; execImage?: string; allowHostExec?: boolean } = {};
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		const value = argv[index + 1];
		switch (arg) {
			case "--port": {
				const parsed = Number(value);
				if (!value || !Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
					return { error: "--port requires a valid port number (1-65535)" };
				}
				flags.port = parsed;
				index++;
				break;
			}
			case "--label":
				if (!value) return { error: "--label requires a value" };
				flags.label = value;
				index++;
				break;
			case "--exec-image":
				if (!value) return { error: "--exec-image requires a value" };
				flags.execImage = value;
				index++;
				break;
			case "--allow-host-exec":
				flags.allowHostExec = true;
				break;
			default:
				return { error: `unexpected argument: ${arg}` };
		}
	}
	return flags;
}

/** `issuepilot serve`: webhook listener feeding the fix pipeline; runs until killed. */
async function runServe(argv: string[]): Promise<number> {
	const parsed = parseServeFlags(argv);
	if ("error" in parsed) {
		console.error(`error: ${parsed.error}\n\n${USAGE}`);
		return 1;
	}
	const serve = resolveServeConfig(parsed);
	if ("error" in serve) {
		console.error(`error: ${serve.error}\n\n${USAGE}`);
		return 1;
	}
	const { server } = await startServe(serve);
	console.error(
		`[issuepilot] serve: listening on :${serve.port} (POST /webhook), trigger label "${serve.triggerLabel}", runs are serial`,
	);
	const shutdown = () => {
		console.error("[issuepilot] serve: shutting down; queued and in-flight runs will finish");
		server.close();
	};
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
	// Stays open until killed; after close() the process exits once the in-flight run finishes.
	return new Promise(() => undefined);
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
	const filtered = filterRunRecords(records, parsed);
	if (filtered.length === 0) {
		console.error(`[issuepilot] no run records found in ${runsDir}`);
		return 1;
	}
	console.log(renderReport(summarizeRuns(filtered)));
	return 0;
}

interface ReplayFlags {
	model?: string;
	budgetUsd?: number;
	timeoutMinutes?: number;
	execImage?: string;
	allowHostExec?: boolean;
}

function parseReplayFlags(argv: string[]): { runId: string; flags: ReplayFlags } | { error: string } {
	const positional = positionalArgs(argv);
	if (positional.length !== 1) {
		return { error: "expected exactly one run id, e.g. 20261206-002754-issue10-ifcsdf" };
	}
	const [runId] = positional;
	if (!validRunId(runId)) {
		return { error: `invalid run id "${runId}"` };
	}
	const flags: ReplayFlags = {};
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
			case "--allow-host-exec":
				flags.allowHostExec = true;
				break;
			default:
				if (arg.startsWith("--")) return { error: `unknown flag: ${arg}` };
		}
	}
	return { runId, flags };
}

/** `issuepilot replay <run-id>`: dry-run a past run at its recorded base commit. */
async function runReplay(argv: string[]): Promise<number> {
	const parsed = parseReplayFlags(argv);
	if ("error" in parsed) {
		console.error(`error: ${parsed.error}\n\n${USAGE}`);
		return 1;
	}
	const runsDir = process.env.ISSUEPILOT_RUNS_DIR ?? "runs";
	const original = findRunRecord(await readRunRecords(runsDir), parsed.runId);
	if (!original) {
		console.error(`error: no run record "${parsed.runId}" in ${runsDir}`);
		return 1;
	}
	if (!original.baseCommit) {
		console.error(`error: run ${parsed.runId} has no recorded baseCommit; it cannot be replayed`);
		return 1;
	}
	if (!/^[0-9a-f]{7,40}$/i.test(original.baseCommit)) {
		console.error(`error: run ${parsed.runId} has malformed baseCommit "${original.baseCommit}"`);
		return 1;
	}

	// Model precedence: --model > ISSUEPILOT_MODEL > the original run's model,
	// so "same config, new prompt" and "swap the model" both work.
	let config: ReturnType<typeof resolveConfig>;
	try {
		config = resolveConfig({
			repo: original.repo,
			issue: original.issue,
			model: parsed.flags.model ?? process.env.ISSUEPILOT_MODEL ?? original.model ?? undefined,
			budgetUsd: parsed.flags.budgetUsd,
			timeoutMinutes: parsed.flags.timeoutMinutes,
			execImage: parsed.flags.execImage,
			allowHostExec: parsed.flags.allowHostExec,
			comment: false,
		});
	} catch (error) {
		console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
	config.replay = { of: original.id, baseCommit: original.baseCommit };

	console.error(
		`[issuepilot] replay ${original.id}: ${config.repo}#${config.issue} base=${original.baseCommit} model=${config.model ?? "(settings default)"} budget=$${config.budgetUsd} or ${config.budgetTokens} tokens`,
	);
	const result = await runIssue(config);

	const { record } = result;
	console.error(`[issuepilot] status=${record.status} cost=$${record.costUsd.toFixed(4)}${record.blockedCommands.length > 0 ? ` blocked=${record.blockedCommands.length}` : ""}`);
	if (result.recordPath) console.error(`[issuepilot] run record: ${result.recordPath}`);
	console.log(renderReplayReport(original, record));
	return record.status === "pr_opened" ? 0 : 1;
}

async function main(argv: string[]): Promise<number> {
	loadDotEnv();
	const [command, ...rest] = argv;
	if (command === "eval") return runEval(rest);
	if (command === "serve") return runServe(rest);
	if (command === "replay") return runReplay(rest);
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

	let config: ReturnType<typeof resolveConfig>;
	try {
		config = resolveConfig({
			repo: issueRef.repo,
			issue: issueRef.issue,
			model: parsed.flags.model,
			budgetUsd: parsed.flags.budgetUsd,
			timeoutMinutes: parsed.flags.timeoutMinutes,
			execImage: parsed.flags.execImage,
			allowHostExec: parsed.flags.allowHostExec,
			comment: !parsed.flags.noComment,
		});
	} catch (error) {
		console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}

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
