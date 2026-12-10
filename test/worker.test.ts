import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agentSafeEnv, resolveConfig } from "../src/config.ts";
import type { SuiteEvidence } from "../src/runs.ts";
import type { SafetyGateState } from "../src/safety/extension.ts";
import type { SuiteVerification } from "../src/suite.ts";
import type { TokenRates } from "../src/usage.ts";
import type { WorkerDeps, WorkerMessage, WorkerSession } from "../src/worker.ts";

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
	rates?: TokenRates | undefined;
	repro?: { ok: true; evidence: { script: string; baseRun: string; fixRun: string } } | { ok: false; reason: string };
	suite?: SuiteVerification | ((options: { fixTree: string; baseTree: string; timeoutMs: number }) => SuiteVerification);
}) {
	const calls: {
		git: string[];
		comments: string[];
		prs: unknown[];
		tokens: string[];
		removed: string[];
		suites: string[];
		containers: string[];
		sessionOptions: Array<{ containerRuntime?: unknown; projectContext?: string; repoMap?: { fileCount: number; text: string } }>;
		reproRunners: unknown[];
		trusted: string[];
		evidence: string[];
	} = {
		git: [],
		comments: [],
		prs: [],
		tokens: [],
		removed: [],
		suites: [],
		containers: [],
		sessionOptions: [],
		reproRunners: [],
		trusted: [],
		evidence: [],
	};
	const deps: WorkerDeps = {
		createGithubClient: (_repo, token) => {
			calls.tokens.push(token ?? "none");
			return {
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
			};
		},
		git: {
			cloneRepo: async (repo, dir) => {
				calls.git.push(`clone ${repo} ${dir}`);
			},
			captureBase: async () => "base-sha",
			fetchCommit: async (_dir, sha) => {
				calls.git.push(`fetch ${sha}`);
			},
			createFixBranch: async (_dir, branch) => {
				calls.git.push(`branch ${branch}`);
			},
			collectChanges: async () => options.changes,
			commitFix: async (_dir, issue, summary) => {
				calls.git.push(`commit #${issue} ${summary}`);
				return "abc1234";
			},
			headCommit: async () => "abc1234",
			pushBranch: async (_dir, branch) => {
				calls.git.push(`push ${branch}`);
			},
			defaultBranch: async () => "main",
			createTrustedWorktree: async (trustedOptions) => {
				calls.trusted.push(`create ${trustedOptions.targetWorktree} ${trustedOptions.base} ${trustedOptions.branch}`);
			},
			applyAgentChanges: async (applyOptions) => {
				calls.trusted.push(`apply ${applyOptions.sourceWorktree} ${applyOptions.targetWorktree}`);
			},
			addedFiles: async () => [],
			createEvidenceTrees: async () => {
				calls.evidence.push("create");
				const root = join(tempRoot, "evidence");
				return { root, fixTree: join(root, "fix"), baseTree: join(root, "base") };
			},
			disposeEvidenceTrees: async () => {
				calls.evidence.push("dispose");
			},
		},
		verifyReproduction: async (reproOptions) => {
			calls.reproRunners.push(reproOptions.runFor);
			return (
				options.repro ?? {
					ok: true,
					evidence: { script: ".issuepilot/repro.cjs", baseRun: "exit 1", fixRun: "exit 0" },
				}
			);
		},
		verifySuite: async (suiteOptions) => {
			calls.suites.push(`${suiteOptions.fixTree} ${suiteOptions.baseTree} ${suiteOptions.timeoutMs}`);
			const suite = options.suite;
			if (typeof suite === "function") return suite(suiteOptions);
			return (
				suite ?? {
					ok: true,
					evidence: { command: "npm test", status: "passed", fixRun: "exit 0", baseRun: undefined } satisfies SuiteEvidence,
				}
			);
		},
		removeWorktree: async (path) => {
			calls.removed.push(path);
		},
		startContainer: async (containerOptions) => {
			calls.containers.push(`start ${containerOptions.image} ${containerOptions.name} ${containerOptions.worktree}`);
			return {
				containerId: "cid123",
				exec: async (_command, _cwd, execOptions) => {
					execOptions.onData(Buffer.from(`container: ${_command}`));
					return { exitCode: 0 };
				},
				run: async (command: string[]) => ({
					exitCode: 0,
					stdout: Buffer.from(`ran ${command.join(" ")}`),
					stderr: "",
				}),
				searchTool: "grep" as const,
				stop: async () => {
					calls.containers.push("stop");
				},
			};
		},
		stopContainer: async () => {
			calls.containers.push("stop");
		},
		createSession: async (sessionOptions) => {
			calls.sessionOptions.push(sessionOptions);
			return { session: options.session, rates: options.rates, dispose: () => {} };
		},
		loadContextFile: async () => ({ status: "missing", path: ".issuepilot/context.md" }),
		generateRepoMap: async () => ({ version: 1 as const, repo: "owner/repo", baseCommit: "base-sha", fileCount: 0, truncated: false, text: "(repo map unavailable)" }),
		now: () => 1_000,
		randomId: () => "xyz",
	};
	return { deps, calls };
}

describe("host shell resolution", () => {
	const onWindows = process.platform === "win32";

	it.skipIf(!onWindows)("prefers the ISSUEPILOT_SHELL_PATH override", async () => {
		const { resolveHostShellPath } = await import("../src/agent/session.ts");
		const shell = join(tempRoot, "custom-shell.exe");
		await writeFile(shell, "");
		expect(resolveHostShellPath({ ISSUEPILOT_SHELL_PATH: shell })).toBe(shell);
	});

	it.skipIf(!onWindows)("resolves Git Bash from ProgramFiles-style roots", async () => {
		const { resolveHostShellPath } = await import("../src/agent/session.ts");
		const gitBash = join(tempRoot, "pf", "Git", "bin", "bash.exe");
		await mkdir(dirname(gitBash), { recursive: true });
		await writeFile(gitBash, "");
		expect(resolveHostShellPath({ ProgramFiles: join(tempRoot, "pf"), PATH: "" })).toBe(gitBash);
	});

	it.skipIf(!onWindows)("derives the bundled bash from the Git installation on PATH", async () => {
		const { resolveHostShellPath } = await import("../src/agent/session.ts");
		const gitCmd = join(tempRoot, "gitroot", "cmd");
		const gitBash = join(tempRoot, "gitroot", "bin", "bash.exe");
		await mkdir(gitCmd, { recursive: true });
		await mkdir(dirname(gitBash), { recursive: true });
		await writeFile(join(gitCmd, "git.exe"), "");
		await writeFile(gitBash, "");
		expect(resolveHostShellPath({ PATH: `C:\\Windows\\System32;${gitCmd}` })).toBe(gitBash);
	});

	it.skipIf(!onWindows)("skips WSL shims when scanning PATH for bash.exe", async () => {
		const { resolveHostShellPath } = await import("../src/agent/session.ts");
		const shimDir = join(tempRoot, "WindowsApps");
		const realDir = join(tempRoot, "realbash");
		await mkdir(shimDir, { recursive: true });
		await mkdir(realDir, { recursive: true });
		await writeFile(join(shimDir, "bash.exe"), "");
		await writeFile(join(realDir, "bash.exe"), "");
		expect(resolveHostShellPath({ PATH: `C:\\Windows\\System32;${shimDir};${realDir}` })).toBe(join(realDir, "bash.exe"));
	});

	it.skipIf(!onWindows)("returns undefined when only WSL shims are on PATH", async () => {
		const { resolveHostShellPath } = await import("../src/agent/session.ts");
		expect(resolveHostShellPath({ PATH: "C:\\Windows\\System32" })).toBeUndefined();
	});

	it.skipIf(onWindows)("lets pi resolve on non-Windows platforms", async () => {
		const { resolveHostShellPath } = await import("../src/agent/session.ts");
		expect(resolveHostShellPath()).toBeUndefined();
	});
});

describe("replay pipeline", () => {
	it("pins the recorded base commit before branching and performs zero external side effects", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("work done\nRESULT: FIXED guard empty input")]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: true, stat: " src/x.ts | 2 +" } });
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: false });
		config.replay = { of: "orig-run", baseCommit: "deadbee" };

		const result = await runIssue(config, deps);

		expect(result.record.status).toBe("pr_opened");
		expect(result.record.replayOf).toBe("orig-run");
		expect(result.record.diffStat).toBe(" src/x.ts | 2 +");
		expect(result.record.prUrl).toBeUndefined();
		expect(result.prUrl).toBeUndefined();
		// The baseline is fetched after the clone and before the fix branch.
		const fetchIndex = calls.git.indexOf("fetch deadbee");
		expect(fetchIndex).toBeGreaterThan(calls.git.findIndex((entry) => entry.startsWith("clone")));
		expect(calls.git.indexOf("branch issuepilot/issue-42")).toBeGreaterThan(fetchIndex);
		// Dry run: nothing leaves the machine.
		expect(calls.git.some((entry) => entry.startsWith("push"))).toBe(false);
		expect(calls.prs.length).toBe(0);
		expect(calls.comments.length).toBe(0);
		expect(calls.git.some((entry) => entry.startsWith("assign"))).toBe(false);
	});

	it("replays a failing verdict without opening a PR", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("RESULT: CANNOT_REPRODUCE no failing test")]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: false, stat: "" } });
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: false });
		config.replay = { of: "orig-run", baseCommit: "deadbee" };

		const result = await runIssue(config, deps);

		expect(result.record.status).toBe("failed");
		expect(result.record.failureCategory).toBe("cannot_reproduce");
		expect(result.record.replayOf).toBe("orig-run");
		expect(calls.prs.length).toBe(0);
		expect(calls.comments.length).toBe(0);
	});

	it("leaves ordinary runs untouched when no replay marker is set", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("work done\nRESULT: FIXED guard empty input")]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: true, stat: " src/x.ts | 2 +" } });
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: true });

		const result = await runIssue(config, deps);

		expect(result.record.replayOf).toBeUndefined();
		expect(result.record.diffStat).toBe(" src/x.ts | 2 +");
		expect(calls.git.some((entry) => entry.startsWith("fetch"))).toBe(false);
		expect(calls.prs.length).toBe(1);
		expect(calls.git.some((entry) => entry.startsWith("push issuepilot/issue-42"))).toBe(true);
	});
});

describe("project context pipeline", () => {
	it("passes the loaded context block to the session and records its size", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("work done\nRESULT: FIXED guard empty input")]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: true, stat: " src/x.ts | 2 +" } });
		deps.loadContextFile = async () => ({
			status: "loaded",
			path: ".issuepilot/context.md",
			chars: 123,
			truncated: false,
			text: "<project-context path=\".issuepilot/context.md\">data</project-context>",
		});
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: false });
		config.contextFile = ".issuepilot/context.md";

		const result = await runIssue(config, deps);

		expect(result.record.contextFileChars).toBe(123);
		expect(calls.sessionOptions[0].projectContext).toContain("project-context");
	});

	it("loads nothing and records nothing when the context file is not configured", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("work done\nRESULT: FIXED guard empty input")]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: true, stat: " src/x.ts | 2 +" } });
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: false });

		const result = await runIssue(config, deps);

		expect(result.record.contextFileChars).toBeUndefined();
		expect(calls.sessionOptions[0].projectContext).toBeUndefined();
	});
});

describe("scratchpad pipeline", () => {
	it("records scratchpad size and tool calls when enabled", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([
			{
				role: "assistant",
				content: [
					{ type: "toolCall", name: "scratchpad_write" },
					{ type: "toolCall", name: "scratchpad_read" },
					{ type: "toolCall", name: "read" },
					{ type: "toolCall", name: "grep" },
					{ type: "toolCall", name: "bash" },
					{ type: "text", text: "work done\nRESULT: FIXED guard empty input" },
				],
				usage: { cost: { total: 0.1 }, input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
			},
		]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: true, stat: " src/x.ts | 2 +" } });
		// The agent writes its notes during the session; createSession observes
		// the post-reset worktree, so writing here simulates exactly that.
		deps.createSession = async (sessionOptions) => {
			calls.sessionOptions.push(sessionOptions);
			await mkdir(join(sessionOptions.cwd, ".issuepilot"), { recursive: true });
			await writeFile(join(sessionOptions.cwd, ".issuepilot", "notes.md"), "confirmed notes");
			return { session, rates: undefined, dispose: () => {} };
		};
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: false });
		config.scratchpad = true;

		const result = await runIssue(config, deps);

		expect(result.record.scratchpadChars).toBe("confirmed notes".length);
		expect(result.record.toolCalls).toEqual({ scratchpad: 2, read: 1, grep: 1, bash: 1 });
	});

	it("records nothing when the scratchpad is off", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("work done\nRESULT: FIXED guard empty input")]);
		const { deps } = makeDeps({ session, changes: { dirty: true, stat: " src/x.ts | 2 +" } });
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: false });

		const result = await runIssue(config, deps);

		expect(result.record.scratchpadChars).toBeUndefined();
		expect(result.record.toolCalls).toBeUndefined();
	});
});

describe("repo map pipeline", () => {
	const map = (baseCommit: string) => ({ version: 1 as const, repo: "owner/repo", baseCommit, fileCount: 7, truncated: false, text: "MAPTEXT" });

	it("generates the map at the captured base and passes it to the session in tool mode", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("work done\nRESULT: FIXED guard empty input")]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: true, stat: " src/x.ts | 2 +" } });
		const generated: string[] = [];
		deps.generateRepoMap = async (options) => {
			generated.push(options.baseCommit);
			return map(options.baseCommit);
		};
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: false });
		config.repoMap = true;

		const result = await runIssue(config, deps);

		expect(generated).toEqual(["base-sha"]);
		expect(result.record.repoMapChars).toBe("MAPTEXT".length);
		expect(result.record.repoMapMode).toBe("tool");
		expect(calls.sessionOptions[0].repoMap).toMatchObject({ fileCount: 7 });
		expect(result.record.status).toBe("pr_opened");
	});

	it("records the prompt-mode variant", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("work done\nRESULT: FIXED guard empty input")]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: true, stat: " src/x.ts | 2 +" } });
		deps.generateRepoMap = async (options) => map(options.baseCommit);
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: false });
		config.repoMap = true;
		config.repoMapMode = "prompt";

		const result = await runIssue(config, deps);

		expect(result.record.repoMapMode).toBe("prompt");
		expect(result.record.repoMapChars).toBe("MAPTEXT".length);
		expect(calls.sessionOptions[0].repoMap).toMatchObject({ text: "MAPTEXT" });
	});

	it("continues the run without a map when generation throws (fail-open)", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("work done\nRESULT: FIXED guard empty input")]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: true, stat: " src/x.ts | 2 +" } });
		deps.generateRepoMap = async () => {
			throw new Error("git exploded");
		};
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: false });
		config.repoMap = true;

		const result = await runIssue(config, deps);

		expect(result.record.status).toBe("pr_opened");
		expect(result.record.repoMapChars).toBeUndefined();
		expect(result.record.repoMapMode).toBeUndefined();
		expect(calls.sessionOptions[0].repoMap).toBeUndefined();
	});

	it("pins the replay map to the replayed base commit", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("work done\nRESULT: FIXED guard empty input")]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: true, stat: " src/x.ts | 2 +" } });
		const generated: string[] = [];
		deps.generateRepoMap = async (options) => {
			generated.push(options.baseCommit);
			return map(options.baseCommit);
		};
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: false });
		config.repoMap = true;
		config.replay = { of: "orig-run", baseCommit: "deadbee" };

		const result = await runIssue(config, deps);

		// The replay fetches the original base and the map is generated from it.
		expect(generated).toEqual(["base-sha"]);
		expect(calls.git.indexOf("fetch deadbee")).toBeGreaterThan(-1);
		expect(result.record.repoMapMode).toBe("tool");
	});
});

const _gateState: SafetyGateState = { blocked: [] };

// Tests must never write into the repository's runs/ or work/ directories:
// those hold real run records, and a test record there corrupts `issuepilot eval`.
let tempRoot: string;
let runsDir: string;
let workDir: string;

beforeAll(async () => {
	tempRoot = await mkdtemp(join(tmpdir(), "issuepilot-worker-test-"));
	runsDir = join(tempRoot, "runs");
	workDir = join(tempRoot, "work");
});

afterAll(async () => {
	await rm(tempRoot, { recursive: true, force: true });
});

/** Config pinned to the test temp dirs; overrides are test-specific settings. */
function testConfig(overrides: Partial<Parameters<typeof resolveConfig>[0]> = {}) {
	const { repo = "owner/repo", issue = 42, ...rest } = overrides;
	return resolveConfig({ repo, issue, runsDir, workDir, allowHostExec: true, ...rest });
}

// The delivery path requires a token to push; resolveConfig reads it here.
beforeEach(() => {
	process.env.GITHUB_TOKEN = "test-token";
});

describe("container tool wiring", () => {
	it("swaps every file tool for a container-backed twin via same-name extension overrides", async () => {
		const { resolveToolWiring } = await import("../src/agent/session.ts");
		const plain = resolveToolWiring("C:\\work", undefined);
		expect(plain.tools).toContain("bash");
		// The `tools` allowlist filters extension-registered tools too — the
		// vendored fetch/search must be listed or they are silently dropped.
		expect(plain.tools).toContain("fetch");
		expect(plain.tools).toContain("search");
		expect(plain.overrides.map((tool) => (tool as { name: string }).name)).toEqual(["bash"]);

		const contained = resolveToolWiring("C:\\work", {
			exec: async () => ({ exitCode: 0 }),
			run: async () => ({ exitCode: 0, stdout: Buffer.alloc(0), stderr: "" }),
			searchTool: "grep",
		});
		expect(contained.tools).toContain("bash");
		expect(contained.overrides.map((tool) => (tool as { name: string }).name)).toEqual(["bash", "read", "edit", "write", "grep"]);
	});
});

describe("worker pipeline", () => {
	it("opens a draft PR and comments when the agent reports FIXED with changes", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("work done\nRESULT: FIXED guard empty input")]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: true, stat: " src/x.ts | 2 +" } });
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: true });

		const result = await runIssue(config, deps);

		expect(result.record.status).toBe("pr_opened");
		expect(result.record.failureCategory).toBeUndefined();
		expect(result.record.baseCommit).toBe("base-sha");
		expect(result.record.reproEvidence).toEqual({ script: ".issuepilot/repro.cjs", baseRun: "exit 1", fixRun: "exit 0" });
		// Without a container, the factory falls back to host runners.
		expect(typeof calls.reproRunners[0]).toBe("function");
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
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: true });

		const result = await runIssue(config, deps);

		expect(result.record.status).toBe("failed");
		expect(result.record.failureCategory).toBe("cannot_reproduce");
		expect(result.prUrl).toBeUndefined();
		expect(calls.prs.length).toBe(0);
		// No fix means no trusted clone is built.
		expect(calls.trusted.length).toBe(0);
		expect(calls.comments[1]).toContain("CANNOT_REPRODUCE".length > 0 ? "Reason" : "Reason");
		expect(calls.comments[1]).toContain("no failing test");
	});

	it("marks budget_exceeded when worker-computed spend passes the USD cap", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("mid-work", 0.4), assistantMessage("more", 0.4)]);
		// 120 tokens per message at $5000/Mtok = $0.60 per message; $1.20 total > $0.5 cap.
		const rates: TokenRates = { input: 5000, output: 5000, cacheRead: 5000, cacheWrite: 5000 };
		const { deps, calls } = makeDeps({ session, changes: { dirty: false, stat: "" }, rates });
		const config = testConfig({ repo: "owner/repo", issue: 42, budgetUsd: 0.5, comment: true });

		// The budget check runs on session events; fire one as soon as the worker subscribes.
		session.subscribe = (fn: (event: unknown) => void) => {
			fn(undefined);
			return () => {};
		};
		const result = await runIssue(config, deps);

		expect(result.record.status).toBe("budget_exceeded");
		expect(result.record.failureCategory).toBe("budget");
		expect(result.record.costUsd).toBeCloseTo(1.2);
		expect(calls.prs.length).toBe(0);
		expect(calls.comments.at(-1)).toContain("$0.5 spend cap");
	});

	it("falls back to the token cap when the model has no pricing", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("mid-work"), assistantMessage("more")]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: false, stat: "" }, rates: undefined });
		const config = testConfig({ repo: "owner/repo", issue: 42, budgetTokens: 200, comment: true });

		session.subscribe = (fn: (event: unknown) => void) => {
			fn(undefined);
			return () => {};
		};
		const result = await runIssue(config, deps);

		expect(result.record.status).toBe("budget_exceeded");
		expect(result.record.failureCategory).toBe("budget");
		// 240 billed tokens total (2 x 120) over the 200-token cap.
		expect(result.record.outcome).toContain("200-token cap");
		expect(result.record.outcome).toContain("no catalog pricing");
		expect(calls.prs.length).toBe(0);
		expect(calls.comments.at(-1)).toContain("200-token cap");
	});

	it("reports no-changes failure when the agent says FIXED on a clean worktree", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("RESULT: FIXED nothing actually changed")]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: false, stat: "" } });
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: false });

		const result = await runIssue(config, deps);

		expect(result.record.status).toBe("failed");
		expect(result.record.failureCategory).toBe("no_changes");
		expect(calls.comments.length).toBe(0);
	});

	it("routes agent bash through a per-run container when execImage is set", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("work done\nRESULT: FIXED guard empty input")]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: true, stat: " src/x.ts | 2 +" } });
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: false, execImage: "node:24-slim" });

		const result = await runIssue(config, deps);

		expect(result.record.status).toBe("pr_opened");
		expect(result.record.containerImage).toBe("node:24-slim");
		// One container runs the agent session on the untrusted worktree; a second
		// one runs evidence on the trusted clone.
		const starts = calls.containers.filter((entry) => entry.startsWith("start node:24-slim issuepilot-"));
		expect(starts.length).toBe(2);
		expect(starts[0]).toContain(`${workDir}/`);
		expect(starts[0]).not.toContain("-trusted");
		expect(starts[1]).toContain(join(tempRoot, "evidence"));
		// The session must receive the container-backed tool runtime.
		expect(calls.sessionOptions[0]?.containerRuntime).toBeDefined();
		// Evidence reruns (untrusted code) route into the container too.
		expect(calls.reproRunners[0]).toBeDefined();
		expect(calls.containers.filter((entry) => entry === "stop").length).toBe(2);
		expect(calls.evidence).toEqual(["create", "dispose"]);
	});

	it("delivers from a trusted clone seeded with only the agent's file changes", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("work done\nRESULT: FIXED guard empty input")]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: true, stat: " src/x.ts | 2 +" } });
		const config = testConfig({ comment: false });

		const result = await runIssue(config, deps);

		expect(result.record.status).toBe("pr_opened");
		expect(calls.trusted.length).toBe(2);
		expect(calls.trusted[0]).toContain("create ");
		expect(calls.trusted[0]).toContain("base-sha");
		expect(calls.trusted[0]).toContain("issuepilot/issue-42");
		expect(calls.trusted[1]).toContain("apply ");
		expect(calls.trusted[1]).toContain(`${workDir}/`);
		expect(calls.trusted[1]).toContain("-trusted");
	});

	it("refuses to push when evidence rewrites the trusted commit", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("work done\nRESULT: FIXED guard empty input")]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: true, stat: " src/x.ts | 2 +" } });
		// commitFix returns abc1234; the post-evidence HEAD is different.
		deps.git.headCommit = async () => "tampered-sha";

		const result = await runIssue(testConfig({ comment: false }), deps);

		expect(result.record.status).toBe("failed");
		expect(result.record.failureCategory).toBe("infra_error");
		expect(calls.prs.length).toBe(0);
		expect(calls.git.some((entry) => entry.startsWith("push"))).toBe(false);
	});

	it("stops the container even when the run fails with an infra error", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("RESULT: FIXED guard empty input")]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: false, stat: "" } });
		deps.git.collectChanges = async () => {
			throw new Error("git exploded");
		};
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: false, execImage: "node:24-slim" });

		const result = await runIssue(config, deps);

		expect(result.record.status).toBe("failed");
		expect(result.record.failureCategory).toBe("infra_error");
		expect(calls.containers.filter((entry) => entry === "stop").length).toBe(1);
	});

	it("never starts a container when execImage is unset", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("work done\nRESULT: FIXED guard empty input")]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: true, stat: " src/x.ts | 2 +" } });
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: false });

		const result = await runIssue(config, deps);
		expect(result.record.status).toBe("pr_opened");
		expect(result.record.containerImage).toBeUndefined();
		expect(calls.containers.length).toBe(0);
		expect(calls.sessionOptions[0]?.containerRuntime).toBeUndefined();
	});

	it("classifies blocked reasons from the machine-readable category token", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: false });

		const design = fakeSession([assistantMessage("RESULT: BLOCKED design the public API shape needs a human decision")]);
		const designResult = await runIssue(config, makeDeps({ session: design, changes: { dirty: false, stat: "" } }).deps);
		expect(designResult.record.failureCategory).toBe("needs_design_decision");

		const preExisting = fakeSession([assistantMessage("RESULT: BLOCKED pre-existing the build script fails without my change")]);
		const preExistingResult = await runIssue(config, makeDeps({ session: preExisting, changes: { dirty: false, stat: "" } }).deps);
		expect(preExistingResult.record.failureCategory).toBe("pre_existing_failure");
	});

	it("rejects the delivery when the diff guard trips", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("RESULT: FIXED huge rework")]);
		const lines = ` src/x.ts | 160 ${"+".repeat(10)}`;
		const { deps, calls } = makeDeps({ session, changes: { dirty: true, stat: `${lines}\n 1 file changed, 160 insertions(+)` } });
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: true });

		const result = await runIssue(config, deps);

		expect(result.record.status).toBe("failed");
		expect(result.record.failureCategory).toBe("diff_too_large");
		expect(result.record.reproEvidence).toBeUndefined();
		expect(calls.prs.length).toBe(0);
		expect(calls.git.some((entry) => entry.startsWith("push"))).toBe(false);
		expect(calls.comments.at(-1)).toContain("too large for a mechanical fix");
		expect(calls.comments.at(-1)).toContain("issuepilot/issue-42");
	});

	it("rejects the delivery when the worker rerun finds no reproduction evidence", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("RESULT: FIXED guard empty input")]);
		const { deps, calls } = makeDeps({
			session,
			changes: { dirty: true, stat: " src/x.ts | 2 +" },
			repro: { ok: false, reason: "repro script passed against the base commit — it does not reproduce the reported bug" },
		});
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: true });

		const result = await runIssue(config, deps);

		expect(result.record.status).toBe("failed");
		expect(result.record.failureCategory).toBe("no_reproduction_evidence");
		expect(result.record.reproEvidence).toBeUndefined();
		expect(result.prUrl).toBeUndefined();
		expect(calls.prs.length).toBe(0);
		expect(calls.git.some((entry) => entry.startsWith("push"))).toBe(false);
		expect(calls.comments.at(-1)).toContain("reproduction evidence was rejected");
		expect(calls.comments.at(-1)).toContain("issuepilot/issue-42");
	});

	it("rejects the delivery and records tests_failed when the suite breaks on the fix", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("RESULT: FIXED guard empty input")]);
		const { deps, calls } = makeDeps({
			session,
			changes: { dirty: true, stat: " src/x.ts | 2 +" },
			suite: {
				ok: false,
				category: "tests_failed",
				reason: "test suite passed at the base commit but fails on the fixed code (exit 1)\nboom",
			},
		});
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: true });

		const result = await runIssue(config, deps);

		expect(result.record.status).toBe("failed");
		expect(result.record.failureCategory).toBe("tests_failed");
		expect(result.record.suiteEvidence).toBeUndefined();
		expect(result.prUrl).toBeUndefined();
		expect(calls.prs.length).toBe(0);
		expect(calls.git.some((entry) => entry.startsWith("push"))).toBe(false);
		expect(calls.comments.at(-1)).toContain("did not pass on the fix");
		expect(calls.comments.at(-1)).toContain("issuepilot/issue-42");
	});

	it("records suite_not_runnable instead of tests_failed when the suite cannot run", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("RESULT: FIXED guard empty input")]);
		const { deps, calls } = makeDeps({
			session,
			changes: { dirty: true, stat: " src/x.ts | 2 +" },
			suite: {
				ok: false,
				category: "suite_not_runnable",
				reason: "test suite could not run on the fixed code (exit 127)",
			},
		});

		const result = await runIssue(testConfig({ comment: true }), deps);

		expect(result.record.status).toBe("failed");
		expect(result.record.failureCategory).toBe("suite_not_runnable");
		expect(calls.prs.length).toBe(0);
	});

	it("opens the PR when a suite failure is pre-existing, recording the evidence", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("RESULT: FIXED guard empty input")]);
		const { deps, calls } = makeDeps({
			session,
			changes: { dirty: true, stat: " src/x.ts | 2 +" },
			suite: {
				ok: true,
				evidence: { command: "npm test", status: "pre_existing_failure", fixRun: "exit 1", baseRun: "exit 1" },
			},
		});
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: false });

		const result = await runIssue(config, deps);

		expect(result.record.status).toBe("pr_opened");
		expect(result.prUrl).toBe("https://github.com/owner/repo/pull/7");
		expect(result.record.suiteEvidence).toEqual({
			command: "npm test",
			status: "pre_existing_failure",
			fixRun: "exit 1",
			baseRun: "exit 1",
		});
		expect(calls.prs.length).toBe(1);
	});

	it("skips the suite rerun when the repo has no test script, and never reruns it after a repro rejection", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: false });

		const cleanSession = fakeSession([assistantMessage("RESULT: FIXED guard empty input")]);
		const clean = makeDeps({
			session: cleanSession,
			changes: { dirty: true, stat: " src/x.ts | 2 +" },
			suite: { ok: true, evidence: undefined },
		});
		const cleanResult = await runIssue(config, clean.deps);
		expect(cleanResult.record.status).toBe("pr_opened");
		expect(cleanResult.record.suiteEvidence).toBeUndefined();
		expect(clean.calls.suites.length).toBe(1);

		const reproFailSession = fakeSession([assistantMessage("RESULT: FIXED guard empty input")]);
		const reproFail = makeDeps({
			session: reproFailSession,
			changes: { dirty: true, stat: " src/x.ts | 2 +" },
			repro: { ok: false, reason: "rejected" },
		});
		const reproFailResult = await runIssue(config, reproFail.deps);
		expect(reproFailResult.record.status).toBe("failed");
		expect(reproFail.calls.suites.length).toBe(0);
	});

	it("never delivers when the wall-clock timeout fired but prompt resolved normally", async () => {
		const { runIssue } = await import("../src/worker.ts");
		// The timeout fires at ~120ms; the session ignores abort and resolves
		// the prompt afterwards with a FIXED marker — delivery must not happen.
		const slowSession = fakeSession([assistantMessage("RESULT: FIXED guard empty input")]);
		slowSession.prompt = async () => {
			await new Promise((resolve) => setTimeout(resolve, 400));
		};
		const { deps, calls } = makeDeps({ session: slowSession, changes: { dirty: true, stat: " src/x.ts | 2 +" } });
		const config = testConfig({ repo: "owner/repo", issue: 42, timeoutMinutes: 0.002, comment: true });

		const result = await runIssue(config, deps);

		expect(result.record.status).toBe("failed");
		expect(result.record.failureCategory).toBe("budget");
		expect(result.record.outcome).toContain("Wall-clock timeout");
		expect(result.prUrl).toBeUndefined();
		expect(calls.prs.length).toBe(0);
		expect(calls.git.some((entry) => entry.startsWith("commit"))).toBe(false);
		expect(calls.git.some((entry) => entry.startsWith("push"))).toBe(false);
		expect(calls.comments.at(-1)).toContain("wall-clock cap");
	});

	it("stops before delivery when the wall-clock deadline expires during evidence", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("RESULT: FIXED guard empty input")]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: true, stat: " src/x.ts | 2 +" } });
		deps.verifyReproduction = async () => {
			await new Promise((resolve) => setTimeout(resolve, 300));
			return { ok: true, evidence: { script: ".issuepilot/repro.cjs", baseRun: "exit 1", fixRun: "exit 0" } };
		};

		const result = await runIssue(testConfig({ timeoutMinutes: 0.002, comment: true }), deps);

		expect(result.record.status).toBe("failed");
		expect(result.record.failureCategory).toBe("budget");
		expect(calls.prs.length).toBe(0);
		expect(calls.git.some((entry) => entry.startsWith("push"))).toBe(false);
	});

	it("keeps the worker token available across runs but out of the agent environment", async () => {
		const { runIssue } = await import("../src/worker.ts");
		process.env.GITHUB_TOKEN = "worker-secret";
		const session = fakeSession([assistantMessage("work done\nRESULT: FIXED guard empty input")]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: true, stat: " src/x.ts | 2 +" } });
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: false });

		await runIssue(config, deps);

		expect(calls.tokens).toEqual(["worker-secret"]);
		expect(process.env.GITHUB_TOKEN).toBe("worker-secret");
		expect(agentSafeEnv()).not.toHaveProperty("GITHUB_TOKEN");
		expect(testConfig({ repo: "owner/repo", issue: 43 })).toMatchObject({ githubToken: "worker-secret" });
	});

	it("cleans up the worktree on success and budget abort, keeps it on failure", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: false });

		const successSession = fakeSession([assistantMessage("RESULT: FIXED guard empty input")]);
		const success = makeDeps({ session: successSession, changes: { dirty: true, stat: " src/x.ts | 2 +" } });
		const successResult = await runIssue(config, success.deps);
		expect(successResult.record.status).toBe("pr_opened");
		expect(success.calls.removed).toEqual([
			`${workDir}/${successResult.record.id}`,
			`${workDir}/${successResult.record.id}-trusted`,
		]);

		const budgetSession = fakeSession([assistantMessage("mid-work")]);
		const budget = makeDeps({ session: budgetSession, changes: { dirty: false, stat: "" } });
		budget.deps.git.cloneRepo = async () => {
			throw new Error("network down");
		};
		const failureResult = await runIssue(config, budget.deps);
		expect(failureResult.record.status).toBe("failed");
		expect(budget.calls.removed).toEqual([]);

		const abortedSession = fakeSession([assistantMessage("mid-work")]);
		const aborted = makeDeps({ session: abortedSession, changes: { dirty: false, stat: "" }, rates: undefined });
		const abortedConfig = testConfig({ repo: "owner/repo", issue: 42, budgetTokens: 50, comment: false });
		abortedSession.subscribe = (fn: (event: unknown) => void) => {
			fn(undefined);
			return () => {};
		};
		const abortedResult = await runIssue(abortedConfig, aborted.deps);
		expect(abortedResult.record.status).toBe("budget_exceeded");
		expect(aborted.calls.removed.length).toBe(1);
	});

	it("comments a worker error when cloning fails", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([]);
		const { deps, calls } = makeDeps({ session, changes: { dirty: false, stat: "" } });
		deps.git.cloneRepo = async () => {
			throw new Error("network down");
		};
		const config = testConfig({ repo: "owner/repo", issue: 42, comment: true });

		const result = await runIssue(config, deps);

		expect(result.record.status).toBe("failed");
		expect(result.record.failureCategory).toBe("infra_error");
		expect(result.record.outcome).toContain("network down");
		expect(calls.comments.at(-1)).toContain("internal error");
	});

	it("writes run records under the configured temp dir, never the repository runs/ dir", async () => {
		const { runIssue } = await import("../src/worker.ts");
		const session = fakeSession([assistantMessage("RESULT: FIXED guard empty input")]);
		const { deps } = makeDeps({ session, changes: { dirty: true, stat: " src/x.ts | 2 +" } });
		const config = testConfig({ comment: false });

		const result = await runIssue(config, deps);

		expect(result.recordPath).toBe(`${runsDir}/${result.record.id}.json`);
		expect(existsSync(join(process.cwd(), "runs", `${result.record.id}.json`))).toBe(false);
	});
});
