/**
 * Git plumbing for the worker: clone a clean copy, create the fix branch,
 * collect the diff, commit, and push. Shell-outs to the git CLI; the push
 * authenticates through a credential helper that prints the token from an
 * environment variable, so the token never lands on the command line, in
 * URLs, config, or logs.
 */

import { execFile } from "node:child_process";

export interface GitOptions {
	/** GitHub token for clone and push; optional for read-only operations. */
	token: string | undefined;
	/** Transport for remote access; ssh uses the local agent's keys. Defaults to https. */
	protocol?: "https" | "ssh";
	/** Working directory for the command. */
	cwd?: string;
	/** Extra environment for the git child process (e.g. the push token). */
	env?: Record<string, string>;
}

export interface GitChange {
	/** Whether the worktree has changes relative to the base commit. */
	dirty: boolean;
	/** `git diff --stat` output, for the PR body. */
	stat: string;
}

function run(args: string[], options: GitOptions): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile("git", args, { cwd: options.cwd, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: options.env }, (error, stdout, stderr) => {
			if (error) {
				reject(new Error(`git ${args[0]} failed: ${stderr.trim() || error.message}`));
			} else {
				resolve(stdout);
			}
		});
	});
}

/**
 * Arguments and child environment for an authenticated https push. The token
 * travels only in the child's environment: the credential helper is a shell
 * snippet that reads it from there, so it never appears in the git command
 * line (process listings, crash dumps, error messages). The empty helper
 * first resets any configured helpers, preventing fallback prompts; terminal
 * prompts are disabled outright.
 */
export function httpsPushConfig(token: string): { args: string[]; env: Record<string, string> } {
	return {
		args: [
			"-c",
			"credential.helper=",
			"-c",
			"credential.helper=!f() { echo username=x-access-token; echo password=$ISSUEPILOT_PUSH_TOKEN; }; f",
		],
		env: { GIT_TERMINAL_PROMPT: "0", ISSUEPILOT_PUSH_TOKEN: token },
	};
}

function remoteUrl(repo: string, protocol: "https" | "ssh"): string {
	return protocol === "ssh" ? `git@github.com:${repo}.git` : `https://github.com/${repo}.git`;
}

/**
 * Arguments and child environment for a clone. https clones authenticate with
 * the same credential helper as pushes (token in the child environment), so a
 * private repository clones without the token appearing in argv; without a
 * token, terminal prompts are disabled so a private clone fails fast instead
 * of waiting for input. Pure; testable.
 */
export function cloneConfig(
	repo: string,
	dir: string,
	protocol: "https" | "ssh",
	token: string | undefined,
): { args: string[]; env: Record<string, string> | undefined } {
	// autocrlf off: end-of-line conversion would otherwise rewrite every cloned file.
	const cloneArgs = ["-c", "core.autocrlf=false", "clone", "--depth=50", remoteUrl(repo, protocol), dir];
	if (protocol === "ssh") return { args: cloneArgs, env: undefined };
	if (!token) return { args: cloneArgs, env: { GIT_TERMINAL_PROMPT: "0" } };
	const auth = httpsPushConfig(token);
	return { args: [...auth.args, ...cloneArgs], env: auth.env };
}

/** Shallow-clone `repo` into `dir`, with enough history for a meaningful diff. */
export async function cloneRepo(repo: string, dir: string, options: GitOptions): Promise<void> {
	const { args, env } = cloneConfig(repo, dir, options.protocol ?? "https", options.token);
	await run(args, { ...options, env: env ? { ...options.env, ...env } : options.env });
}

/** Capture the branch-point commit; the baseline the fix diff is measured against. */
export async function captureBase(dir: string): Promise<string> {
	const output = await run(["rev-parse", "HEAD"], { cwd: dir, token: undefined });
	return output.trim();
}

/** Create and check out the fix branch from the remote default branch. */
export async function createFixBranch(dir: string, branch: string): Promise<void> {
	await run(["checkout", "-b", branch], { cwd: dir, token: undefined });
}

/** Check out an arbitrary commit (detached HEAD); the worktree must be clean. */
export async function checkoutCommit(dir: string, sha: string): Promise<void> {
	await run(["checkout", sha], { cwd: dir, token: undefined });
}

/** Check out an existing local branch by name. */
export async function checkoutBranch(dir: string, branch: string): Promise<void> {
	await run(["checkout", branch], { cwd: dir, token: undefined });
}

/** Stage everything and report changes relative to the base commit (covers agent-made commits). */
/** Files added on HEAD relative to `base`, used to detect unrun new tests. */
export async function addedFiles(dir: string, base: string): Promise<string[]> {
	const output = await run(["diff", "--name-status", base, "HEAD"], { cwd: dir, token: undefined });
	return output
		.split("\n")
		.filter((line) => line.startsWith("A\t"))
		.map((line) => line.slice(2).trim())
		.filter((path) => path.length > 0);
}

export async function collectChanges(dir: string, base: string): Promise<GitChange> {
	await run(["add", "--all"], { cwd: dir, token: undefined });
	const stat = await run(["diff", base, "--stat"], { cwd: dir, token: undefined });
	return { dirty: stat.trim().length > 0, stat: stat.trim() };
}

/** Commit staged changes, or return the existing HEAD when the agent already committed. */
export async function commitFix(dir: string, issue: number, summary: string, base: string): Promise<string> {
	const head = (await run(["rev-parse", "HEAD"], { cwd: dir, token: undefined })).trim();
	if (head !== base) return head;
	await run(
		["commit", "--all", "--message", `fix: ${summary}\n\nAutomated fix by IssuePilot for #${issue}.`],
		{ cwd: dir, token: undefined },
	);
	return run(["rev-parse", "--short", "HEAD"], { cwd: dir, token: undefined }).then((output) => output.trim());
}

/** Branch namespace owned by the bot; force-pushes are confined to it. */
const ISSUEPILOT_BRANCH_PREFIX = "issuepilot/issue-";

/**
 * Push the fix branch to origin. The bot's own branch (`issuepilot/issue-<n>`)
 * is deterministic across reruns, so it is force-updated; the remote branch —
 * and any open PR on it — reflects the latest run instead of piling up dead
 * branches. Other branch names are never force-pushed. https pushes carry the
 * token in the child environment (see httpsPushConfig); ssh uses the local
 * agent.
 */
export async function pushBranch(dir: string, branch: string, token: string, protocol: "https" | "ssh" = "https"): Promise<void> {
	const pushArgs = branch.startsWith(ISSUEPILOT_BRANCH_PREFIX)
		? ["push", "--force", "--set-upstream", "origin", branch]
		: ["push", "--set-upstream", "origin", branch];
	if (protocol === "ssh") {
		await run(pushArgs, { cwd: dir, token: undefined });
		return;
	}
	const { args, env } = httpsPushConfig(token);
	await run([...args, ...pushArgs], { cwd: dir, token, env });
}

/** Read the remote default branch name. */
export async function defaultBranch(dir: string): Promise<string> {
	const output = await run(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { cwd: dir, token: undefined });
	return output.trim().replace(/^origin\//, "") || "main";
}
