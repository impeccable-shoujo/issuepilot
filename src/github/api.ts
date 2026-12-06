/**
 * GitHub API access through the gh CLI: read an issue with comments, post
 * comments, open draft PRs. The exec function is injectable so tests can run
 * without gh or network.
 */

import { execFile } from "node:child_process";

export type GhExec = (args: string[], stdin?: string) => Promise<string>;

/**
 * Real gh runner: inherits the environment, plus the worker's GitHub token as
 * GH_TOKEN per call when given — the token is injected per child process, so
 * it never needs to live in the shared environment the agent sees.
 */
export function ghExec(token?: string, timeoutMs = 120_000): GhExec {
	return (args, stdin) =>
		new Promise((resolve, reject) => {
			const env = token ? { ...process.env, GH_TOKEN: token } : undefined;
			const child = execFile(
				"gh",
				args,
				{ maxBuffer: 16 * 1024 * 1024, windowsHide: true, env, timeout: timeoutMs },
				(error, stdout, stderr) => {
					if (error) {
						reject(new Error(`gh ${args[0]} failed: ${stderr.trim() || error.message}`));
					} else {
						resolve(stdout);
					}
				},
			);
			// `--body-file -` reads the body from stdin so bodies never appear in argv.
			if (stdin !== undefined) child.stdin?.end(stdin);
		});
}

export interface GhIssue {
	number: number;
	title: string;
	body: string;
	comments: Array<{ author: string; body: string }>;
}

export class GitHubClient {
	readonly repo: string;
	private readonly exec: GhExec;
	private login: string | undefined;

	constructor(repo: string, exec: GhExec = ghExec()) {
		this.repo = repo;
		this.exec = exec;
	}

	private args(...rest: string[]): string[] {
		return ["--repo", this.repo, ...rest];
	}

	/** Fetch issue title, body, and comment bodies. */
	async getIssue(number: number): Promise<GhIssue> {
		const output = await this.exec(
			this.args("issue", "view", String(number), "--json", "number,title,body,comments"),
		);
		const parsed = JSON.parse(output) as {
			number: number;
			title: string;
			body: string | null;
			comments: Array<{ author: { login: string }; body: string }>;
		};
		return {
			number: parsed.number,
			title: parsed.title,
			body: parsed.body ?? "",
			comments: parsed.comments.map((comment) => ({ author: comment.author.login, body: comment.body })),
		};
	}

	/** Post a comment on the issue. */
	async commentOnIssue(number: number, body: string): Promise<void> {
		await this.exec(this.args("issue", "comment", String(number), "--body-file", "-"), body);
	}

	/** Login of the authenticated bot account (cached after the first call). */
	async selfLogin(): Promise<string> {
		if (!this.login) {
			this.login = (await this.exec(["api", "user", "--jq", ".login"])).trim();
		}
		return this.login;
	}

	/** Assign the issue to the bot account: claiming is visible in the issue UI. */
	async assignToIssue(number: number, login: string): Promise<void> {
		await this.exec(this.args("issue", "edit", String(number), "--add-assignee", login));
	}

	/** Open PR for a branch, if one exists. Closed/merged PRs are not reused. */
	private async openPrForBranch(branch: string): Promise<string | undefined> {
		try {
			const output = await this.exec(this.args("pr", "view", branch, "--json", "state,url"));
			const parsed = JSON.parse(output) as { state?: string; url?: string };
			return parsed.state === "OPEN" && parsed.url ? parsed.url : undefined;
		} catch {
			// No PR, or gh cannot resolve the branch; fall through to create.
			return undefined;
		}
	}

	/** Open a draft PR from `branch` into `base`. Returns the PR URL. When an
	 * open PR already exists for the branch (reruns force-update the same
	 * branch), the existing PR is the deliverable and its URL is returned. */
	async openDraftPr(options: { branch: string; base: string; title: string; body: string }): Promise<string> {
		const existing = await this.openPrForBranch(options.branch);
		if (existing) return existing;
		try {
			const output = await this.exec(
				[
					"pr",
					"create",
					"--repo",
					this.repo,
					"--draft",
					"--head",
					options.branch,
					"--base",
					options.base,
					"--title",
					options.title,
					"--body-file",
					"-",
				],
				options.body,
			);
			const url = output.trim().split("\n").find((line) => line.startsWith("http"));
			if (!url) throw new Error(`gh pr create returned no URL: ${output.trim()}`);
			return url;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const existing = /already exists[\s\S]*?(https:\/\/\S+\/pull\/\d+)/.exec(message)?.[1];
			if (!existing) {
				if (/no commits between/i.test(message)) {
					throw new Error(
						`cannot open a PR for ${options.branch}: its previous PR was likely merged and the branch has no new commits against ${options.base}`,
					);
				}
				throw error;
			}
			return existing;
		}
	}
}

/** Render issue comments for the system prompt. */
export function renderComments(issue: GhIssue): string[] {
	return issue.comments.map((comment) => `@${comment.author}: ${comment.body}`);
}

/** PR body for an automated fix. */
export function prBody(options: { issue: number; summary: string; stat: string; runId: string }): string {
	return [
		`Automated fix for #${options.issue}, produced by IssuePilot (run \`${options.runId}\`).`,
		"",
		"## Summary",
		options.summary,
		"",
		"## Changes",
		"```",
		options.stat,
		"```",
		"",
		`Fixes #${options.issue}`,
		"",
		"Review required: this PR is a draft and is never merged automatically.",
	].join("\n");
}
