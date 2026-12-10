import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createEvidenceTrees, disposeEvidenceTrees } from "../src/git.ts";
import { verifyReproduction } from "../src/repro.ts";

const exec = promisify(execFile);

const BUGGY_STATS = `function average(numbers) {
	const sum = numbers.reduce((a, b) => a + b, 0);
	return sum / numbers.length;
}
module.exports = { average };
`;

const FIXED_STATS = `function average(numbers) {
	const sum = numbers.reduce((a, b) => a + b, 0);
	return numbers.length === 0 ? 0 : sum / numbers.length;
}
module.exports = { average };
`;

const REPRO_CJS = `const { average } = require("../src/stats.js");
if (average([]) !== 0) process.exit(1);
`;

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		await rm(tempDirs.pop() as string, { recursive: true, force: true });
	}
});

interface RepoOptions {
	/** Repro script file name under .issuepilot (default repro.cjs). */
	reproName?: string;
	repro?: string;
	/** Extra files to commit, e.g. a Python project in a subdirectory. */
	extraFiles?: Record<string, string>;
}

/** A two-commit repo: base has the bug, the fix branch has the fix and a repro script. */
async function makeRepo(options: RepoOptions & { stats: string }): Promise<{ dir: string; base: string; branch: string }> {
	const dir = await mkdtemp(join(tmpdir(), "issuepilot-repro-"));
	tempDirs.push(dir);
	const git = (...args: string[]) => exec("git", args, { cwd: dir });
	await git("init");
	await git("config", "user.email", "test@example.com");
	await git("config", "user.name", "test");
	await mkdir(join(dir, "src"), { recursive: true });
	await writeFile(join(dir, "src", "stats.js"), BUGGY_STATS);
	for (const [path, content] of Object.entries(options.extraFiles ?? {})) {
		await mkdir(join(dir, dirname(path)), { recursive: true });
		await writeFile(join(dir, path), content);
	}
	await git("add", "--all");
	await git("commit", "--message", "base");
	const base = (await exec("git", ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
	await git("checkout", "-b", "issuepilot/issue-1");
	await writeFile(join(dir, "src", "stats.js"), options.stats);
	if (options.repro !== undefined) {
		await mkdir(join(dir, ".issuepilot"), { recursive: true });
		await writeFile(join(dir, ".issuepilot", options.reproName ?? "repro.cjs"), options.repro);
	}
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

describe("reproduction verification", () => {
	it("accepts a repro that fails at base and passes on the fix", async () => {
		const repo = await makeRepo({ stats: FIXED_STATS, repro: REPRO_CJS });

		const result = await withTrees(repo, (trees) => verifyReproduction(trees));

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.evidence.script).toBe(".issuepilot/repro.cjs");
			expect(result.evidence.baseRun).toContain("exit 1");
			expect(result.evidence.fixRun).toContain("exit 0");
		}
	});

	it("rejects a repro that also passes against the base commit", async () => {
		const repo = await makeRepo({ stats: FIXED_STATS, repro: "process.exit(0);\n" });

		const result = await withTrees(repo, (trees) => verifyReproduction(trees));

		expect(result).toEqual({ ok: false, reason: "repro script passed against the base commit — it does not reproduce the reported bug" });
	});

	it("rejects a repro that fails on the fixed code", async () => {
		const repo = await makeRepo({ stats: FIXED_STATS, repro: "process.exit(1);\n" });

		const result = await withTrees(repo, (trees) => verifyReproduction(trees));

		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("failed on the fixed code");
	});

	it("rejects when no repro script was committed", async () => {
		const repo = await makeRepo({ stats: FIXED_STATS });

		const result = await withTrees(repo, (trees) => verifyReproduction(trees));

		expect(result).toEqual({ ok: false, reason: "no .issuepilot/repro.* script was committed with the fix" });
	});

	it("rejects unsupported script types", async () => {
		const repo = await makeRepo({ stats: FIXED_STATS, reproName: "repro.txt", repro: "not executable" });

		const result = await withTrees(repo, (trees) => verifyReproduction(trees));

		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("unsupported repro script type");
	});

	it("runs both snapshots through an injected runner (container mode)", async () => {
		const repo = await makeRepo({ stats: FIXED_STATS, repro: REPRO_CJS });
		const runs: Array<{ dir: string; command: string[]; timeoutMs: number }> = [];

		const result = await withTrees(repo, (trees) =>
			verifyReproduction({
				...trees,
				runFor: (dir) => async (command, timeoutMs) => {
					runs.push({ dir, command, timeoutMs });
					if (command[1] === "--version") return { code: 0, output: "interpreter ok" };
					const isBase = dir === trees.baseTree;
					return { code: isBase ? 1 : 0, output: isBase ? "repro failed" : "repro passed" };
				},
			}),
		);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.evidence.script).toBe(".issuepilot/repro.cjs");
			expect(result.evidence.fixRun).toBe("exit 0\nrepro passed");
			expect(result.evidence.baseRun).toBe("exit 1\nrepro failed");
		}
		// availability probe first, then the two script runs
		expect(runs).toHaveLength(3);
		expect(runs[0]?.command).toEqual(["node", "--version"]);
		expect(runs[1]?.dir).toContain("fix");
		expect(runs[2]?.dir).toContain("base");
		expect(runs.every((entry) => entry.command[0] === "node")).toBe(true);
		expect(runs.every((entry) => entry.timeoutMs > 0)).toBe(true);
	});

	it("fails fast with an actionable reason when the interpreter is missing", async () => {
		const repo = await makeRepo({ stats: FIXED_STATS, repro: REPRO_CJS });
		const scriptRuns: string[][] = [];

		const result = await withTrees(repo, (trees) =>
			verifyReproduction({
				...trees,
				runFor: () => async (command) => {
					if (command[1] === "--version") return { code: 127, output: "command not found" };
					scriptRuns.push(command);
					return { code: 0, output: "" };
				},
			}),
		);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.reason).toContain("no repro interpreter available (tried node)");
			expect(result.reason).toContain("commit a repro script in a language this environment supports");
		}
		expect(scriptRuns).toHaveLength(0);
	});

	const PY_REPRO = `import sys\nfrom backend.pkg import is_fixed\nsys.exit(0 if is_fixed() else 1)\n`;

	it("runs a Python repro via uv with the project root injected into sys.path", async () => {
		const repo = await makeRepo({
			stats: FIXED_STATS,
			reproName: "repro.py",
			repro: PY_REPRO,
			extraFiles: {
				"backend/pyproject.toml": "[project]\nname='demo'\nversion='0.1'\n",
				"backend/pkg/__init__.py": "def is_fixed():\n    return True\n",
			},
		});
		const runs: Array<{ dir: string; command: string[] }> = [];

		const result = await withTrees(repo, (trees) =>
			verifyReproduction({
				...trees,
				runFor: (dir) => async (command) => {
					runs.push({ dir, command });
					if (command[1] === "--version") return { code: command[0] === "uv" ? 0 : 127, output: "" };
					return { code: dir === trees.baseTree ? 1 : 0, output: "" };
				},
			}),
		);

		expect(result.ok).toBe(true);
		expect(runs[0]?.command).toEqual(["uv", "--version"]);
		const scriptRuns = runs.filter((entry) => entry.command[0] === "uv" && entry.command[1] === "run");
		expect(scriptRuns).toHaveLength(2);
		for (const entry of scriptRuns) {
			expect(entry.command).toContain("--project");
			expect(entry.command).toContain("backend");
			const code = entry.command[entry.command.length - 1] as string;
			expect(code).toContain('sys.path.insert(0,"backend")');
			expect(code).toContain('runpy.run_path(".issuepilot/repro.py"');
			expect(code).toContain('run_name="__main__"');
		}
	});

	it("falls back to python3 when uv is unavailable", async () => {
		const repo = await makeRepo({ stats: FIXED_STATS, reproName: "repro.py", repro: PY_REPRO });
		const scriptRuns: string[][] = [];

		const result = await withTrees(repo, (trees) =>
			verifyReproduction({
				...trees,
				runFor: () => async (command) => {
					if (command[1] === "--version") return { code: command[0] === "python3" ? 0 : 127, output: "" };
					scriptRuns.push(command);
					return { code: 0, output: "" };
				},
			}),
		);

		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("passed against the base commit");
		expect(scriptRuns).toHaveLength(2);
		expect(scriptRuns[0]?.[0]).toBe("python3");
		expect(scriptRuns[0]?.[1]).toBe("-c");
	});
});