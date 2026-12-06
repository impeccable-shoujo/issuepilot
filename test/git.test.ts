import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { captureBase, cloneConfig, collectChanges, commitFix, createFixBranch, defaultBranch, httpsPushConfig, pushBranch } from "../src/git.ts";

const exec = promisify(execFile);

async function git(dir: string, ...args: string[]): Promise<string> {
	const { stdout } = await exec("git", args, { cwd: dir });
	return stdout;
}

async function makeOriginRepo(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "issuepilot-origin-"));
	await git(dir, "init", "--initial-branch=main");
	await git(dir, "config", "user.email", "test@example.com");
	await git(dir, "config", "user.name", "Test");
	const { writeFile } = await import("node:fs/promises");
	await writeFile(join(dir, "README.md"), "demo\n", "utf8");
	await git(dir, "add", "README.md");
	await git(dir, "commit", "-m", "init");
	return dir;
}

const originDir = await makeOriginRepo();
const workDir = await mkdtemp(join(tmpdir(), "issuepilot-work-"));
const cloneDir = join(workDir, "clone");

afterAll(async () => {
	await rm(originDir, { recursive: true, force: true });
	await rm(workDir, { recursive: true, force: true });
});

async function makeClone(): Promise<void> {
	await exec("git", ["clone", originDir, cloneDir]);
	await git(cloneDir, "config", "user.email", "test@example.com");
	await git(cloneDir, "config", "user.name", "Test");
	await git(cloneDir, "update-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
}

describe("https push config", () => {
	it("keeps the token out of the command line and in the child environment", () => {
		const { args, env } = httpsPushConfig("super-secret-token");
		expect(env.ISSUEPILOT_PUSH_TOKEN).toBe("super-secret-token");
		expect(env.GIT_TERMINAL_PROMPT).toBe("0");
		for (const arg of args) {
			expect(arg).not.toContain("super-secret-token");
		}
		const helper = args.find((arg) => arg.startsWith("credential.helper=!"));
		expect(helper).toBeDefined();
		expect(helper).toContain("$ISSUEPILOT_PUSH_TOKEN");
	});

	it("answers git credential fill with the token from the environment", async () => {
		const { args, env } = httpsPushConfig("fill-probe-token");
		const output = await new Promise<string>((resolve, reject) => {
			const child = execFile("git", [...args, "credential", "fill"], { env: { ...process.env, ...env }, timeout: 15_000 }, (error, stdout) => {
				if (error) reject(error);
				else resolve(stdout);
			});
			child.stdin?.end("protocol=https\nhost=github.com\n\n");
		});
		expect(output).toContain("username=x-access-token");
		expect(output).toContain("password=fill-probe-token");
	});
});

describe("clone config", () => {
	it("authenticates an https clone from the child environment, never argv", () => {
		const { args, env } = cloneConfig("owner/private", "work/x", "https", "secret-token");
		expect(args).toContain("clone");
		expect(args.at(-2)).toBe("https://github.com/owner/private.git");
		expect(args.at(-1)).toBe("work/x");
		for (const arg of args) expect(arg).not.toContain("secret-token");
		expect(env?.ISSUEPILOT_PUSH_TOKEN).toBe("secret-token");
		expect(env?.GIT_TERMINAL_PROMPT).toBe("0");
	});

	it("disables terminal prompts for an unauthenticated https clone", () => {
		const { args, env } = cloneConfig("owner/public", "work/x", "https", undefined);
		expect(args.join(" ")).not.toContain("credential.helper");
		expect(env).toEqual({ GIT_TERMINAL_PROMPT: "0" });
	});

	it("uses the ssh remote without a token", () => {
		const { args, env } = cloneConfig("owner/repo", "work/x", "ssh", "ignored");
		expect(args).toContain("git@github.com:owner/repo.git");
		expect(args.join(" ")).not.toContain("credential.helper");
		expect(env).toBeUndefined();
	});
});

describe("git plumbing", () => {
	it("creates a fix branch and detects, commits changes", async () => {
		await makeClone();
		const base = await captureBase(cloneDir);
		await createFixBranch(cloneDir, "issuepilot/issue-42-xyz");
		await exec("node", ["-e", "require('fs').writeFileSync('src.ts', 'fixed\\n')"], { cwd: cloneDir });

		const before = await collectChanges(cloneDir, base);
		expect(before.dirty).toBe(true);
		expect(before.stat).toContain("src.ts");

		const sha = await commitFix(cloneDir, 42, "guard empty input", base);
		expect(sha).toMatch(/^[0-9a-f]{7,}$/);
		const log = await git(cloneDir, "log", "-1", "--pretty=%B");
		expect(log).toContain("fix: guard empty input");
		expect(log).toContain("#42");
	});

	it("reports a clean worktree as not dirty", async () => {
		const base = await captureBase(cloneDir);
		const clean = await collectChanges(cloneDir, base);
		expect(clean.dirty).toBe(false);
	});

	it("treats an agent-made commit as the change instead of re-committing", async () => {
		const base = await captureBase(cloneDir);
		await exec("node", ["-e", "require('fs').writeFileSync('agent.ts', 'x\\n')"], { cwd: cloneDir });
		await git(cloneDir, "add", "--all");
		await git(cloneDir, "commit", "-m", "agent commit");

		const changes = await collectChanges(cloneDir, base);
		expect(changes.dirty).toBe(true);

		const sha = await commitFix(cloneDir, 42, "guard empty input", base);
		const log = await git(cloneDir, "log", "-1", "--pretty=%s");
		expect(log.trim()).toBe("agent commit");
		expect(sha).not.toBe(base);
	});

	it("reads the remote default branch", async () => {
		expect(await defaultBranch(cloneDir)).toBe("main");
	});

	it("force-updates the bot's own branch on rerun but never other branches", async () => {
		await createFixBranch(cloneDir, "issuepilot/issue-7");
		await exec("node", ["-e", "require('fs').writeFileSync('own.txt', 'one\\n')"], { cwd: cloneDir });
		await git(cloneDir, "add", "--all");
		await git(cloneDir, "commit", "-m", "one");
		await pushBranch(cloneDir, "issuepilot/issue-7", "token", "https");
		const remoteOne = (await git(originDir, "rev-parse", "issuepilot/issue-7")).trim();

		await exec("node", ["-e", "require('fs').writeFileSync('own.txt', 'two\\n')"], { cwd: cloneDir });
		await git(cloneDir, "add", "--all");
		await git(cloneDir, "commit", "-m", "two");
		await pushBranch(cloneDir, "issuepilot/issue-7", "token", "https");
		const remoteTwo = (await git(originDir, "rev-parse", "issuepilot/issue-7")).trim();
		const localHead = (await git(cloneDir, "rev-parse", "HEAD")).trim();

		expect(remoteOne).not.toBe(remoteTwo);
		expect(remoteTwo).toBe(localHead);

		// A branch outside the bot's namespace is plain-pushed: rewriting it and
		// pushing again must be rejected rather than rewriting the remote.
		await createFixBranch(cloneDir, "someone-elses-branch");
		await exec("node", ["-e", "require('fs').writeFileSync('other.txt', 'one\\n')"], { cwd: cloneDir });
		await git(cloneDir, "add", "--all");
		await git(cloneDir, "commit", "-m", "other one");
		await pushBranch(cloneDir, "someone-elses-branch", "token", "https");
		await exec("node", ["-e", "require('fs').writeFileSync('other.txt', 'two\\n')"], { cwd: cloneDir });
		await git(cloneDir, "add", "--all");
		await git(cloneDir, "commit", "--amend", "--message", "other rewritten");
		await expect(pushBranch(cloneDir, "someone-elses-branch", "token", "https")).rejects.toThrow(/failed to push some refs/);
	});
});
