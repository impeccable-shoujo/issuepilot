/**
 * Git plumbing for the worker: clone a clean copy, create the fix branch,
 * collect the diff, commit, and push. Shell-outs to the git CLI; the push
 * authenticates through a credential helper that prints the token from an
 * environment variable, so the token never lands on the command line, in
 * URLs, config, or logs.
 */

import { execFile } from "node:child_process";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readlink, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { SCRATCHPAD_PATH } from "./agent/scratchpad.ts";

export interface GitOptions {
	/** GitHub token for clone and push; optional for read-only operations. */
	token: string | undefined;
	/** Transport for remote access; ssh uses the local agent's keys. Defaults to https. */
	protocol?: "https" | "ssh";
	/** Working directory for the command. */
	cwd?: string;
	/** Extra environment for the git child process (e.g. the push token). */
	env?: Record<string, string>;
	/** Wall-clock cap for the git child, including network operations. */
	timeoutMs?: number;
}

export interface GitChange {
	/** Whether the worktree has changes relative to the base commit. */
	dirty: boolean;
	/** `git diff --stat` output, for the PR body. */
	stat: string;
}

/**
 * Config overrides prepended to every git command. The worktree is untrusted:
 * hooks, fsmonitor commands, and gpg programs written or configured there must
 * never execute on the worker host. The hooks directory is a host temp path
 * that does not exist (and is not mounted into the per-run container).
 */
const NO_HOOKS_DIR = join(tmpdir(), "issuepilot-no-hooks");
const SAFE_GIT_ARGS = ["-c", `core.hooksPath=${NO_HOOKS_DIR}`, "-c", "core.fsmonitor=false", "-c", "commit.gpgsign=false"];

function run(args: string[], options: GitOptions): Promise<string> {
	return new Promise((resolvePromise, reject) => {
		execFile(
			"git",
			[...SAFE_GIT_ARGS, ...args],
			{ cwd: options.cwd, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: options.env, timeout: options.timeoutMs },
			(error, stdout, stderr) => {
				if (error) {
					const command = args.slice(0, 3).join(" ");
					reject(new Error(`git ${command} failed: ${stderr.trim() || error.message}`));
				} else {
					resolvePromise(stdout);
				}
			},
		);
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

/** Canonical remote URL for a repository; used by clone and the explicit push target. */
export function githubRemoteUrl(repo: string, protocol: "https" | "ssh"): string {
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
	const cloneArgs = ["-c", "core.autocrlf=false", "clone", "--depth=50", githubRemoteUrl(repo, protocol), dir];
	if (protocol === "ssh") return { args: cloneArgs, env: undefined };
	if (!token) return { args: cloneArgs, env: { GIT_TERMINAL_PROMPT: "0" } };
	const auth = httpsPushConfig(token);
	return { args: [...auth.args, ...cloneArgs], env: auth.env };
}

/** Shallow-clone `repo` into `dir`, with enough history for a meaningful diff. */
export async function cloneRepo(repo: string, dir: string, options: GitOptions): Promise<void> {
	// `git clone` creates the leaf directory but not missing parents; the run's
	// workDir (e.g. work/) is gitignored and absent on a fresh checkout.
	await mkdir(dirname(dir), { recursive: true });
	const { args, env } = cloneConfig(repo, dir, options.protocol ?? "https", options.token);
	await run(args, { ...options, env: env ? { ...options.env, ...env } : options.env });
}

/**
 * Local config keys the agent can rewrite from inside the worktree. They can
 * execute commands (`filter.*`, hooks, fsmonitor, gpg) or redirect credentials
 * and remotes (`url.*`, `credential.*`, `include*`), so every host-side git
 * operation strips them first. `SAFE_GIT_ARGS` also overrides hooks/fsmonitor/
 * signing on the command line, so a stripped key cannot be reintroduced between
 * two commands by an untrusted repro script.
 */
const UNSAFE_CONFIG_KEY =
	/^(?:filter\.|url\.|credential\.|include(?:if)?\.|remote\.|http\.|https\.|diff\.external$|core\.sshcommand$|core\.hookspath$|core\.fsmonitor$|core\.worktree$|core\.bare$|core\.gitdir$|commit\.gpgsign$|tag\.gpgsign$|gpg\.program$)/i;

export async function sanitizeGitConfig(dir: string): Promise<void> {
	// A `.git` symlink written from the container could point host git at an
	// unrelated directory; only a real entry is acceptable.
	try {
		const gitEntry = await lstat(join(dir, ".git"));
		if (gitEntry.isSymbolicLink()) throw new Error("worktree .git is a symlink; refusing host git operations");
	} catch (error) {
		if (error instanceof Error && error.message.includes("symlink")) throw error;
	}
	let names: string[];
	try {
		names = (await run(["config", "--local", "--name-only", "--list"], { cwd: dir, token: undefined }))
			.split("\n")
			.map((name) => name.trim())
			.filter(Boolean);
	} catch {
		return;
	}
	for (const name of new Set(names)) {
		if (!UNSAFE_CONFIG_KEY.test(name)) continue;
		await run(["config", "--local", "--unset-all", name], { cwd: dir, token: undefined }).catch(() => undefined);
	}
}

/** How a path differs from the base commit: added, modified, or deleted. */
export type ChangeStatus = "A" | "M" | "D";

export interface PathChange {
	status: ChangeStatus;
	path: string;
}

/**
 * Paths changed between `base` and the worktree, including committed and
 * uncommitted changes. Runs with `--no-textconv --no-ext-diff` and without
 * rename detection, so no agent-configured driver is executed while reading.
 */
export async function changedPaths(dir: string, base: string): Promise<PathChange[]> {
	const output = await run(["diff", "--no-renames", "--no-textconv", "--no-ext-diff", "--name-status", "-z", base], {
		cwd: dir,
		token: undefined,
	});
	const tokens = output.split("\0").filter((token) => token.length > 0);
	const changes: PathChange[] = [];
	for (let index = 0; index + 1 < tokens.length; index += 2) {
		const status = tokens[index].charAt(0);
		changes.push({ status: status === "D" ? "D" : status === "A" ? "A" : "M", path: tokens[index + 1] });
	}
	return changes;
}

/** Files present in the worktree but untracked (ignored files excluded). */
export async function untrackedPaths(dir: string): Promise<string[]> {
	const output = await run(["ls-files", "--others", "--exclude-standard", "-z"], { cwd: dir, token: undefined });
	return output.split("\0").filter((path) => path.length > 0);
}

/** Whether a repo-relative path is tracked in the index (so a fresh clone has it). */
export async function isTrackedFile(dir: string, path: string): Promise<boolean> {
	const output = await run(["ls-files", "--", path], { cwd: dir, token: undefined });
	return output.trim().length > 0;
}

/** All tracked paths in the worktree, sorted; the raw input for the repo map. */
export async function trackedPaths(dir: string): Promise<string[]> {
	const output = await run(["ls-files", "-z"], { cwd: dir, token: undefined });
	return output
		.split("\0")
		.filter((path) => path.length > 0)
		.sort();
}

function safeJoin(root: string, relativePath: string): string {
	const target = resolve(root, relativePath);
	const rel = relative(resolve(root), target);
	if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		throw new Error(`path escapes the worktree: ${relativePath}`);
	}
	return target;
}

/** Copy one file or symlink, replacing whatever the target path holds. */
async function copyPath(from: string, to: string): Promise<void> {
	const stats = await lstat(from);
	await mkdir(dirname(to), { recursive: true });
	await rm(to, { recursive: true, force: true });
	if (stats.isSymbolicLink()) {
		await symlink(await readlink(from), to);
		return;
	}
	if (!stats.isFile()) return;
	await copyFile(from, to);
	try {
		await chmod(to, stats.mode);
	} catch {
		// Windows only tracks the read-only bit; content is what matters.
	}
}

/**
 * Mirror the agent's changes into the trusted worktree: modified files are
 * copied, deletions are removed, untracked files are added. Only file content
 * crosses the boundary — the agent's `.git` directory never does, so hooks,
 * config, remotes, and index state cannot follow it. The scratchpad is the
 * bot's reserved run-internal path and never crosses.
 */
export async function copyWorkingTreeChanges(
	sourceDir: string,
	targetDir: string,
	changes: PathChange[],
	untracked: string[],
): Promise<void> {
	for (const change of changes) {
		if (change.path === SCRATCHPAD_PATH) continue;
		const to = safeJoin(targetDir, change.path);
		if (change.status === "D") {
			await rm(to, { recursive: true, force: true });
			continue;
		}
		await copyPath(safeJoin(sourceDir, change.path), to);
	}
	const changed = new Set(changes.map((change) => change.path));
	for (const path of untracked) {
		if (changed.has(path) || path === SCRATCHPAD_PATH) continue;
		await copyPath(safeJoin(sourceDir, path), safeJoin(targetDir, path));
	}
}

/** Bring the agent's working tree changes into the trusted clone. */
export async function applyAgentChanges(options: {
	sourceWorktree: string;
	targetWorktree: string;
	base: string;
}): Promise<void> {
	const changes = await changedPaths(options.sourceWorktree, options.base);
	const untracked = await untrackedPaths(options.sourceWorktree);
	await copyWorkingTreeChanges(options.sourceWorktree, options.targetWorktree, changes, untracked);
}

/** Two disposable snapshots (fix and base) used for evidence reruns. */
export interface EvidenceTrees {
	/** Parent directory mounted into the verification container. */
	root: string;
	/** Fix commit snapshot. */
	fixTree: string;
	/** Base commit snapshot. */
	baseTree: string;
}

/**
 * Create disposable plain snapshots of the fix and base commits. Each is a
 * `git worktree`, but its `.git` file is removed before anything untrusted
 * runs: a repro/suite script can then write files in the snapshot without
 * reaching the trusted repository's metadata, and side effects cannot break a
 * later checkout. The snapshots live outside the trusted worktree's mount.
 */
export async function createEvidenceTrees(repoDir: string, base: string): Promise<EvidenceTrees> {
	await sanitizeGitConfig(repoDir);
	const root = await mkdtemp(join(tmpdir(), "issuepilot-evidence-"));
	const fixTree = join(root, "fix");
	const baseTree = join(root, "base");
	try {
		await run(["worktree", "add", "--detach", fixTree, "HEAD"], { cwd: repoDir, token: undefined });
		await run(["worktree", "add", "--detach", baseTree, base], { cwd: repoDir, token: undefined });
	} catch (error) {
		await rm(root, { recursive: true, force: true });
		await run(["worktree", "prune"], { cwd: repoDir, token: undefined }).catch(() => undefined);
		throw error;
	}
	await rm(join(fixTree, ".git"), { force: true });
	await rm(join(baseTree, ".git"), { force: true });
	return { root, fixTree, baseTree };
}

export async function disposeEvidenceTrees(repoDir: string, root: string): Promise<void> {
	await rm(root, { recursive: true, force: true }).catch(() => undefined);
	await run(["worktree", "prune"], { cwd: repoDir, token: undefined }).catch(() => undefined);
}

/**
 * Build the worktree the worker will trust: a fresh clone from origin at the
 * base commit, on the fix branch, with a bot-local identity. The agent's
 * worktree is never used as a git source (a local fetch would execute its
 * `uploadpack` config), so only `applyAgentChanges` later feeds it.
 */
export async function createTrustedWorktree(options: {
	repo: string;
	targetWorktree: string;
	base: string;
	branch: string;
	token: string | undefined;
	protocol: "https" | "ssh";
	/** Wall-clock cap for the clone. */
	timeoutMs?: number;
}): Promise<void> {
	await cloneRepo(options.repo, options.targetWorktree, {
		token: options.token,
		protocol: options.protocol,
		timeoutMs: options.timeoutMs,
	});
	const dir = options.targetWorktree;
	const hasBase = async (): Promise<boolean> => {
		try {
			await run(["cat-file", "-e", `${options.base}^{commit}`], { cwd: dir, token: undefined });
			return true;
		} catch {
			return false;
		}
	};
	if (!(await hasBase())) {
		// The remote moved past the shallow depth between clone and fix; fetch
		// deeper once so the base commit is still available as the diff point.
		await run(["fetch", "--depth=200", "origin"], { cwd: dir, token: undefined });
		if (!(await hasBase())) throw new Error(`base commit ${options.base} is not reachable from the trusted clone`);
	}
	await run(["checkout", "-B", options.branch, options.base], { cwd: dir, token: undefined });
	await run(["config", "--local", "user.name", "IssuePilot"], { cwd: dir, token: undefined });
	await run(["config", "--local", "user.email", "issuepilot@users.noreply.github.com"], { cwd: dir, token: undefined });
}

/** Capture the branch-point commit; the baseline the fix diff is measured against. */
export async function captureBase(dir: string): Promise<string> {
	const output = await run(["rev-parse", "HEAD"], { cwd: dir, token: undefined });
	return output.trim();
}

/** Current HEAD commit, used to detect a commit rewritten during evidence. */
export async function headCommit(dir: string): Promise<string> {
	const output = await run(["rev-parse", "HEAD"], { cwd: dir, token: undefined });
	return output.trim();
}

/** Create and check out the fix branch from the remote default branch. */
export async function createFixBranch(dir: string, branch: string): Promise<void> {
	await run(["checkout", "-b", branch], { cwd: dir, token: undefined });
}

/**
 * Fetch one historical commit and check it out. GitHub accepts fetch-by-SHA,
 * so a replay can pin the original baseline even when it is far behind the
 * shallow clone's depth. The credential helper keeps any token out of argv.
 * Some servers (and shallow-clone edge cases) refuse shallow fetch-by-SHA;
 * a full-depth fetch of the same SHA is the fallback before giving up.
 */
export async function fetchCommit(dir: string, sha: string, options: Partial<GitOptions> = {}): Promise<void> {
	if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new Error(`invalid commit id: ${sha}`);
	const opts: GitOptions = { token: undefined, ...options };
	const auth = opts.token && (opts.protocol ?? "https") === "https" ? httpsPushConfig(opts.token) : undefined;
	const env = auth ? { ...opts.env, ...auth.env } : opts.env;
	try {
		await run([...(auth?.args ?? []), "fetch", "--depth=1", "origin", sha], { ...opts, cwd: dir, env });
	} catch {
		await run([...(auth?.args ?? []), "fetch", "origin", sha], { ...opts, cwd: dir, env });
	}
	await checkoutCommit(dir, sha);
}

/** Check out an arbitrary commit (detached HEAD); the worktree must be clean. */
export async function checkoutCommit(dir: string, sha: string): Promise<void> {
	await sanitizeGitConfig(dir);
	await run(["checkout", sha], { cwd: dir, token: undefined });
}

/** Check out an existing local branch by name. */
export async function checkoutBranch(dir: string, branch: string): Promise<void> {
	await sanitizeGitConfig(dir);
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
	await sanitizeGitConfig(dir);
	// The scratchpad is a reserved run-internal path (like repro scripts are an
	// intentional one): delete it before `add --all` so it can never enter the
	// diff, the commit, or the PR, whatever the agent wrote there.
	await rm(join(dir, SCRATCHPAD_PATH), { force: true });
	await run(["add", "--all"], { cwd: dir, token: undefined });
	const stat = await run(["diff", base, "--stat"], { cwd: dir, token: undefined });
	return { dirty: stat.trim().length > 0, stat: stat.trim() };
}

/** Commit staged changes, or return the existing HEAD when the agent already committed. */
export async function commitFix(dir: string, issue: number, summary: string, base: string): Promise<string> {
	await sanitizeGitConfig(dir);
	const head = (await run(["rev-parse", "HEAD"], { cwd: dir, token: undefined })).trim();
	if (head !== base) return head;
	await run(
		["commit", "--all", "--message", `fix: ${summary}\n\nAutomated fix by IssuePilot for #${issue}.`],
		{ cwd: dir, token: undefined },
	);
	return run(["rev-parse", "HEAD"], { cwd: dir, token: undefined }).then((output) => output.trim());
}

/** Branch namespace owned by the bot; force-pushes are confined to it. */
const ISSUEPILOT_BRANCH_PREFIX = "issuepilot/issue-";

/**
 * Push the fix branch to an explicit remote URL (never the agent's `origin`
 * config, which it can rewrite). The bot's own branch (`issuepilot/issue-<n>`)
 * is deterministic across reruns, so it is force-updated; other branch names
 * are never force-pushed. https pushes carry the token in the child
 * environment (see httpsPushConfig); ssh uses the local agent.
 */
export async function pushBranch(
	dir: string,
	branch: string,
	token: string,
	protocol: "https" | "ssh" = "https",
	remote = "origin",
	timeoutMs?: number,
): Promise<void> {
	await sanitizeGitConfig(dir);
	const pushArgs = branch.startsWith(ISSUEPILOT_BRANCH_PREFIX)
		? ["push", "--force", remote, `${branch}:${branch}`]
		: ["push", remote, `${branch}:${branch}`];
	if (protocol === "ssh") {
		await run(pushArgs, { cwd: dir, token: undefined, timeoutMs });
		return;
	}
	const { args, env } = httpsPushConfig(token);
	await run([...args, ...pushArgs], { cwd: dir, token, env, timeoutMs });
}

/** Read the remote default branch name. */
export async function defaultBranch(dir: string): Promise<string> {
	const output = await run(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { cwd: dir, token: undefined });
	return output.trim().replace(/^origin\//, "") || "main";
}
