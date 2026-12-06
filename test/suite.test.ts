import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createEvidenceTrees, disposeEvidenceTrees } from "../src/git.ts";
import { detectSuite, parseTestCommand, verifySuite } from "../src/suite.ts";

const exec = promisify(execFile);

const PACKAGE_JSON = JSON.stringify({ name: "suite-fixture", scripts: { test: "node runner.cjs" } });

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		await rm(tempDirs.pop() as string, { recursive: true, force: true });
	}
});

interface RepoOptions {
	/** Runner script committed on the base branch. */
	baseRunner?: string;
	/** Runner script committed on the fix branch; required when baseRunner is absent. */
	fixRunner: string;
	/** Commit package.json only on the fix branch (agent added the suite). */
	packageOnFixOnly?: boolean;
}

/** A two-commit repo whose package.json "test" script runs runner.cjs. */
async function makeRepo(options: RepoOptions): Promise<{ dir: string; base: string; branch: string }> {
	const dir = await mkdtemp(join(tmpdir(), "issuepilot-suite-"));
	tempDirs.push(dir);
	const git = (...args: string[]) => exec("git", args, { cwd: dir });
	await git("init");
	await git("config", "user.email", "test@example.com");
	await git("config", "user.name", "test");
	// A placeholder keeps the base commit non-empty even without a suite.
	await writeFile(join(dir, "README.md"), "fixture\n");
	if (!options.packageOnFixOnly) {
		await writeFile(join(dir, "package.json"), PACKAGE_JSON);
		if (options.baseRunner !== undefined) await writeFile(join(dir, "runner.cjs"), options.baseRunner);
	}
	await git("add", "--all");
	await git("commit", "--message", "base");
	const base = (await exec("git", ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
	await git("checkout", "-b", "issuepilot/issue-1");
	await writeFile(join(dir, "package.json"), PACKAGE_JSON);
	await writeFile(join(dir, "runner.cjs"), options.fixRunner);
	// Keep the fix commit non-empty even when the fixture's runner is unchanged.
	await writeFile(join(dir, "fix-marker.txt"), "fix\n");
	await git("add", "--all");
	await git("commit", "--message", "fix");
	return { dir, base, branch: "issuepilot/issue-1" };
}

/** Snapshot pair plus cleanup for one verification run. */
async function withTrees<T>(repo: { dir: string; base: string }, work: (trees: { fixTree: string; baseTree: string }) => Promise<T>): Promise<T> {
	const trees = await createEvidenceTrees(repo.dir, repo.base);
	try {
		return await work(trees);
	} finally {
		await disposeEvidenceTrees(repo.dir, trees.root);
	}
}

const TIMEOUT_MS = 60_000;

describe("suite detection", () => {
	it("detects pytest configuration and a Makefile test target", async () => {
		const pythonDir = await mkdtemp(join(tmpdir(), "issuepilot-suite-py-"));
		tempDirs.push(pythonDir);
		await writeFile(join(pythonDir, "pyproject.toml"), "[tool.pytest.ini_options]\n");
		expect(await detectSuite(pythonDir)).toEqual({ argv: ["python", "-m", "pytest", "-q"], label: "python -m pytest -q" });

		const makeDir = await mkdtemp(join(tmpdir(), "issuepilot-suite-make-"));
		tempDirs.push(makeDir);
		await writeFile(join(makeDir, "Makefile"), "all:\n\techo ok\n\ntest:\n\tpytest\n");
		expect(await detectSuite(makeDir)).toEqual({ argv: ["make", "test"], label: "make test" });
	});

	it("parses an explicit command and rejects shell metacharacters", () => {
		expect(parseTestCommand("  python -m pytest -q  ")).toEqual({
			argv: ["python", "-m", "pytest", "-q"],
			label: "python -m pytest -q",
		});
		expect(parseTestCommand(undefined)).toBeUndefined();
		expect(() => parseTestCommand("pytest -q; rm -rf /")).toThrow(/shell metacharacters/);
	});

	it("prefers the explicit override over a package.json test script", async () => {
		const dir = await mkdtemp(join(tmpdir(), "issuepilot-suite-override-"));
		tempDirs.push(dir);
		await writeFile(join(dir, "package.json"), PACKAGE_JSON);
		process.env.ISSUEPILOT_TEST_COMMAND = "pytest -q";
		try {
			expect(await detectSuite(dir)).toEqual({ argv: ["pytest", "-q"], label: "pytest -q" });
		} finally {
			delete process.env.ISSUEPILOT_TEST_COMMAND;
		}
	});
});

describe("suite verification", () => {
	it("records a passing suite", async () => {
		const repo = await makeRepo({ baseRunner: 'console.log("base");\nprocess.exit(0);\n', fixRunner: 'console.log("fix");\nprocess.exit(0);\n' });

		const result = await withTrees(repo, (trees) => verifySuite({ ...trees, timeoutMs: TIMEOUT_MS }));

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.evidence?.status).toBe("passed");
			expect(result.evidence?.fixRun).toContain("exit 0");
			expect(result.evidence?.baseRun).toBeUndefined();
		}
	});

	it("rejects a suite that passed at base but fails on the fix", async () => {
		const repo = await makeRepo({ baseRunner: "process.exit(0);\n", fixRunner: 'console.error("boom");\nprocess.exit(1);\n' });

		const result = await withTrees(repo, (trees) => verifySuite({ ...trees, timeoutMs: TIMEOUT_MS }));

		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("passed at the base commit but fails on the fixed code");
	});

	it("records a pre-existing failure when the suite is also red at base", async () => {
		const repo = await makeRepo({
			baseRunner: 'console.log("not ok 1 - known failure");\nprocess.exit(1);\n',
			fixRunner: 'console.log("not ok 1 - known failure");\nprocess.exit(1);\n',
		});

		const result = await withTrees(repo, (trees) => verifySuite({ ...trees, timeoutMs: TIMEOUT_MS }));

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.evidence?.status).toBe("pre_existing_failure");
			expect(result.evidence?.baseRun).toContain("exit 1");
			expect(result.evidence?.fixRun).toContain("exit 1");
		}
	});

	it("rejects a fix that introduces a new failure on top of a red base suite", async () => {
		const repo = await makeRepo({ baseRunner: "process.exit(1);\n", fixRunner: "process.exit(1);\n" });
		const runFor = (dir: string) => async () => ({
			code: 1,
			output: dir.includes("base")
				? "not ok 1 - known failure"
				: "not ok 1 - known failure\nnot ok 2 - new failure",
		});

		const result = await withTrees(repo, (trees) => verifySuite({ ...trees, timeoutMs: TIMEOUT_MS, runFor }));

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.category).toBe("tests_failed");
			expect(result.reason).toContain("new test failure");
			expect(result.reason).toContain("new failure");
		}
	});

	it("fails closed when a red fix and red base have unparseable, different output", async () => {
		const repo = await makeRepo({ baseRunner: "process.exit(1);\n", fixRunner: "process.exit(1);\n" });
		const runFor = (dir: string) => async () => ({
			code: 1,
			output: dir.includes("base") ? "base crashed" : "fix crashed",
		});

		const result = await withTrees(repo, (trees) => verifySuite({ ...trees, timeoutMs: TIMEOUT_MS, runFor }));

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.category).toBe("tests_failed");
			expect(result.reason).toContain("could not be parsed");
		}
	});

	it("runs the setup command in the fix snapshot before the suite", async () => {
		const repo = await makeRepo({ fixRunner: "process.exit(0);\n" });
		const runs: string[][] = [];
		const runFor = () => async (command: string[]) => {
			runs.push(command);
			return { code: 0, output: "" };
		};

		const result = await withTrees(repo, (trees) =>
			verifySuite({ ...trees, timeoutMs: TIMEOUT_MS, setupCommand: "npm ci", runFor }),
		);

		expect(result.ok).toBe(true);
		expect(runs).toEqual([
			["npm", "ci"],
			["npm", "test"],
		]);
	});

	it("reports suite_not_runnable when the setup command fails", async () => {
		const repo = await makeRepo({ fixRunner: "process.exit(0);\n" });
		const runFor = () => async (command: string[]) => ({
			code: command[1] === "ci" ? 1 : 0,
			output: command[1] === "ci" ? "npm ERR! install failed" : "",
		});

		const result = await withTrees(repo, (trees) =>
			verifySuite({ ...trees, timeoutMs: TIMEOUT_MS, setupCommand: "npm ci", runFor }),
		);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.category).toBe("suite_not_runnable");
			expect(result.reason).toContain("setup command failed");
		}
	});

	it("rejects a setup command with shell metacharacters", async () => {
		const repo = await makeRepo({ fixRunner: "process.exit(0);\n" });

		const result = await withTrees(repo, (trees) =>
			verifySuite({ ...trees, timeoutMs: TIMEOUT_MS, setupCommand: "npm ci; rm -rf /" }),
		);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.category).toBe("suite_not_runnable");
			expect(result.reason).toContain("shell metacharacters");
		}
	});

	it("treats a repo without a test script as nothing to verify", async () => {
		const dir = await mkdtemp(join(tmpdir(), "issuepilot-suite-"));
		tempDirs.push(dir);
		const git = (...args: string[]) => exec("git", args, { cwd: dir });
		await git("init");
		await git("config", "user.email", "test@example.com");
		await git("config", "user.name", "test");
		await writeFile(join(dir, "README.md"), "no node here");
		await git("add", "--all");
		await git("commit", "--message", "base");
		const base = (await exec("git", ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
		await git("checkout", "-b", "issuepilot/issue-1");

		const result = await withTrees({ dir, base }, (trees) => verifySuite({ ...trees, timeoutMs: TIMEOUT_MS }));

		expect(result).toEqual({ ok: true, evidence: undefined });
	});

	it("fails closed when the fix adds a failing suite the base never had", async () => {
		const repo = await makeRepo({ packageOnFixOnly: true, fixRunner: "process.exit(1);\n" });

		const result = await withTrees(repo, (trees) => verifySuite({ ...trees, timeoutMs: TIMEOUT_MS }));

		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("the base commit has no test script to compare against");
	});

	it("classifies a missing test runner as suite_not_runnable, not tests_failed", async () => {
		const repo = await makeRepo({ fixRunner: "process.exit(1);\n" });

		const result = await withTrees(repo, (trees) =>
			verifySuite({
				...trees,
				timeoutMs: TIMEOUT_MS,
				runFor: () => async () => ({ code: 127, output: "sh: vitest: command not found" }),
			}),
		);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.category).toBe("suite_not_runnable");
			expect(result.reason).toContain("dependencies");
		}
	});

	it("classifies a base snapshot that cannot run the suite as suite_not_runnable", async () => {
		const repo = await makeRepo({ baseRunner: "process.exit(0);\n", fixRunner: "process.exit(1);\n" });

		const result = await withTrees(repo, (trees) =>
			verifySuite({
				...trees,
				timeoutMs: TIMEOUT_MS,
				runFor: (dir) => async () =>
					dir.includes("base") ? { code: 127, output: "command not found" } : { code: 1, output: "1 failing" },
			}),
		);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.category).toBe("suite_not_runnable");
			expect(result.reason).toContain("base commit");
		}
	});

	it("routes the suite through an injected runner (container mode) without touching host npm", async () => {
		const repo = await makeRepo({ baseRunner: "process.exit(0);\n", fixRunner: 'console.log("fix");\nprocess.exit(0);\n' });
		const runs: Array<{ dir: string; command: string[]; timeoutMs: number }> = [];
		const runFor = (dir: string) => async (command: string[], timeoutMs: number) => {
			runs.push({ dir, command, timeoutMs });
			return { code: 0, output: "suite output" };
		};

		const result = await withTrees(repo, (trees) => verifySuite({ ...trees, timeoutMs: TIMEOUT_MS, runFor }));

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.evidence?.status).toBe("passed");
			expect(result.evidence?.fixRun).toBe("exit 0\nsuite output");
		}
		// A passing fix run short-circuits before the base comparison.
		expect(runs).toHaveLength(1);
		expect(runs[0]?.dir).toContain("fix");
		expect(runs[0]?.command).toEqual(["npm", "test"]);
	});

	it("runs the explicit override through the injected runner", async () => {
		const repo = await makeRepo({ fixRunner: "process.exit(0);\n" });
		const runs: string[][] = [];
		process.env.ISSUEPILOT_TEST_COMMAND = "python -m pytest -q";
		try {
			const result = await withTrees(repo, (trees) =>
				verifySuite({
					...trees,
					timeoutMs: TIMEOUT_MS,
					runFor: () => async (command) => {
						runs.push(command);
						return { code: 0, output: "" };
					},
				}),
			);
			expect(runs).toEqual([["python", "-m", "pytest", "-q"]]);
			expect(result.ok && result.evidence?.command).toBe("python -m pytest -q");
		} finally {
			delete process.env.ISSUEPILOT_TEST_COMMAND;
		}
	});

	it("fails closed when a fix adds test files without a detectable suite", async () => {
		const dir = await mkdtemp(join(tmpdir(), "issuepilot-suite-added-"));
		tempDirs.push(dir);
		const git = (...args: string[]) => exec("git", args, { cwd: dir });
		await git("init");
		await git("config", "user.email", "test@example.com");
		await git("config", "user.name", "test");
		await writeFile(join(dir, "README.md"), "fixture\n");
		await git("add", "--all");
		await git("commit", "--message", "base");
		const base = (await exec("git", ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
		await git("checkout", "-b", "issuepilot/issue-1");
		await writeFile(join(dir, "test_example.py"), "def test_example(): pass\n");
		await git("add", "--all");
		await git("commit", "--message", "fix");

		const result = await withTrees({ dir, base }, (trees) =>
			verifySuite({ ...trees, timeoutMs: TIMEOUT_MS, addedFiles: ["test_example.py"] }),
		);

		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("ISSUEPILOT_TEST_COMMAND");
	});
});