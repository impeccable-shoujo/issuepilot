import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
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

/** A two-commit repo: base has the bug, the fix branch has the fix and a repro script. */
async function makeRepo(options: { stats: string; repro?: string }): Promise<{ dir: string; base: string; branch: string }> {
	const dir = await mkdtemp(join(tmpdir(), "issuepilot-repro-"));
	tempDirs.push(dir);
	const git = (...args: string[]) => exec("git", args, { cwd: dir });
	await git("init");
	await git("config", "user.email", "test@example.com");
	await git("config", "user.name", "test");
	await mkdir(join(dir, "src"), { recursive: true });
	await writeFile(join(dir, "src", "stats.js"), BUGGY_STATS);
	await git("add", "--all");
	await git("commit", "--message", "base");
	const base = (await exec("git", ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
	await git("checkout", "-b", "issuepilot/issue-1");
	await writeFile(join(dir, "src", "stats.js"), options.stats);
	if (options.repro !== undefined) {
		await mkdir(join(dir, ".issuepilot"), { recursive: true });
		await writeFile(join(dir, ".issuepilot", "repro.cjs"), options.repro);
	}
	await git("add", "--all");
	await git("commit", "--message", "fix");
	return { dir, base, branch: "issuepilot/issue-1" };
}

describe("reproduction verification", () => {
	it("accepts a repro that fails at base and passes on the fix, restoring the branch", async () => {
		const { dir, base, branch } = await makeRepo({ stats: FIXED_STATS, repro: REPRO_CJS });

		const result = await verifyReproduction({ worktree: dir, base, branch });

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.evidence.script).toBe(".issuepilot/repro.cjs");
			expect(result.evidence.baseRun).toContain("exit 1");
			expect(result.evidence.fixRun).toContain("exit 0");
		}
		const head = (await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir })).stdout.trim();
		expect(head).toBe(branch);
	});

	it("rejects a repro that also passes against the base commit", async () => {
		const { dir, base, branch } = await makeRepo({ stats: FIXED_STATS, repro: "process.exit(0);\n" });

		const result = await verifyReproduction({ worktree: dir, base, branch });

		expect(result).toEqual({ ok: false, reason: "repro script passed against the base commit — it does not reproduce the reported bug" });
	});

	it("rejects a repro that fails on the fixed code", async () => {
		const { dir, base, branch } = await makeRepo({ stats: FIXED_STATS, repro: "process.exit(1);\n" });

		const result = await verifyReproduction({ worktree: dir, base, branch });

		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("failed on the fixed code");
	});

	it("rejects when no repro script was committed", async () => {
		const { dir, base, branch } = await makeRepo({ stats: FIXED_STATS });

		const result = await verifyReproduction({ worktree: dir, base, branch });

		expect(result).toEqual({ ok: false, reason: "no .issuepilot/repro.* script was committed with the fix" });
	});

	it("rejects unsupported script types", async () => {
		const { dir, base, branch } = await makeRepo({ stats: FIXED_STATS, repro: "not executable" });
		await rm(join(dir, ".issuepilot", "repro.cjs"));
		await writeFile(join(dir, ".issuepilot", "repro.txt"), "not executable");
		await exec("git", ["add", "--all"], { cwd: dir });
		await exec("git", ["commit", "--amend", "--no-edit"], { cwd: dir });

		const result = await verifyReproduction({ worktree: dir, base, branch });

		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("unsupported repro script type");
	});

	it("routes the repro script through an injected runner (container mode)", async () => {
		const { dir, base, branch } = await makeRepo({ stats: FIXED_STATS, repro: REPRO_CJS });
		const runs: Array<{ command: string[]; timeoutMs: number }> = [];
		const run = async (command: string[], timeoutMs: number) => {
			runs.push({ command, timeoutMs });
			// Simulate the container executing the script: fail like the base, pass like the fix.
			const isBase = runs.length === 2;
			return { code: isBase ? 1 : 0, output: isBase ? "repro failed" : "repro passed" };
		};

		const result = await verifyReproduction({ worktree: dir, base, branch, run });

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.evidence.script).toBe(".issuepilot/repro.cjs");
			expect(result.evidence.fixRun).toBe("exit 0\nrepro passed");
			expect(result.evidence.baseRun).toBe("exit 1\nrepro failed");
		}
		// Both runs carry the interpreter command plus the wall-clock cap.
		expect(runs.map((entry) => entry.command)).toEqual([
			["node", ".issuepilot/repro.cjs"],
			["node", ".issuepilot/repro.cjs"],
		]);
		expect(runs.every((entry) => entry.timeoutMs > 0)).toBe(true);
	});
});
