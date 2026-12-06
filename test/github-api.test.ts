import { describe, expect, it } from "vitest";
import { type GhExec, GitHubClient, prBody, renderComments } from "../src/github/api.ts";

function execWith(responses: Record<string, string>): { exec: GhExec; calls: Array<{ args: string[]; stdin?: string }> } {
	const calls: Array<{ args: string[]; stdin?: string }> = [];
	const exec: GhExec = async (args, stdin) => {
		calls.push({ args, stdin });
		const key = args.join(" ");
		const response = responses[key];
		if (response === undefined) throw new Error(`no mock for: ${key}`);
		return response;
	};
	return { exec, calls };
}

describe("GitHubClient", () => {
	it("fetches an issue and maps comments", async () => {
		const { exec } = execWith({
			"--repo owner/repo issue view 42 --json number,title,body,comments": JSON.stringify({
				number: 42,
				title: "Crash on empty input",
				body: "Steps:\n1. run x",
				comments: [{ author: { login: "alice" }, body: "Also happens on Windows" }],
			}),
		});
		const client = new GitHubClient("owner/repo", exec);
		const issue = await client.getIssue(42);
		expect(issue.title).toBe("Crash on empty input");
		expect(issue.body).toBe("Steps:\n1. run x");
		expect(issue.comments).toEqual([{ author: "alice", body: "Also happens on Windows" }]);
	});

	it("posts comments through stdin file", async () => {
		const { exec, calls } = execWith({ "--repo owner/repo issue comment 42 --body-file -": "" });
		const client = new GitHubClient("owner/repo", exec);
		await client.commentOnIssue(42, "hello");
		const call = calls[0];
		expect(call?.args).toContain("--body-file");
		expect(call?.stdin).toBe("hello");
	});

	it("opens a draft PR and returns its URL", async () => {
		const { exec, calls } = execWith({
			"pr create --repo owner/repo --draft --head fix --base main --title t --body-file -":
				"https://github.com/owner/repo/pull/7\n",
		});
		const client = new GitHubClient("owner/repo", exec);
		const url = await client.openDraftPr({ branch: "fix", base: "main", title: "t", body: "b" });
		expect(url).toBe("https://github.com/owner/repo/pull/7");
		const createCall = calls.find((call) => call.args.includes("create"));
		expect(createCall?.stdin).toBe("b");
	});

	it("returns an existing OPEN PR without creating a second one", async () => {
		const { exec, calls } = execWith({
			"--repo owner/repo pr view fix --json state,url": JSON.stringify({
				state: "OPEN",
				url: "https://github.com/owner/repo/pull/3",
			}),
		});
		const client = new GitHubClient("owner/repo", exec);
		const url = await client.openDraftPr({ branch: "fix", base: "main", title: "t", body: "b" });
		expect(url).toBe("https://github.com/owner/repo/pull/3");
		expect(calls.some((call) => call.args.includes("create"))).toBe(false);
	});

	it("creates a new PR when the branch's previous PR is closed", async () => {
		const { exec, calls } = execWith({
			"--repo owner/repo pr view fix --json state,url": JSON.stringify({
				state: "CLOSED",
				url: "https://github.com/owner/repo/pull/3",
			}),
			"pr create --repo owner/repo --draft --head fix --base main --title t --body-file -":
				"https://github.com/owner/repo/pull/4\n",
		});
		const client = new GitHubClient("owner/repo", exec);
		const url = await client.openDraftPr({ branch: "fix", base: "main", title: "t", body: "b" });
		expect(url).toBe("https://github.com/owner/repo/pull/4");
		expect(calls.filter((call) => call.args.includes("create"))).toHaveLength(1);
	});

	it("fails when gh returns no PR URL", async () => {
		const { exec } = execWith({
			"pr create --repo owner/repo --draft --head fix --base main --title t --body-file -": "nothing",
		});
		const client = new GitHubClient("owner/repo", exec);
		await expect(client.openDraftPr({ branch: "fix", base: "main", title: "t", body: "b" })).rejects.toThrow("no URL");
	});

	it("returns the existing PR URL when a PR for the branch already exists", async () => {
		const exec: GhExec = async () => {
			throw new Error(
				'gh pr create failed: a pull request for branch "issuepilot/issue-9" into branch "main" already exists:\nhttps://github.com/owner/repo/pull/11',
			);
		};
		const client = new GitHubClient("owner/repo", exec);
		const url = await client.openDraftPr({ branch: "issuepilot/issue-9", base: "main", title: "t", body: "b" });
		expect(url).toBe("https://github.com/owner/repo/pull/11");
	});

	it("still fails for other pr create errors", async () => {
		const exec: GhExec = async () => {
			throw new Error("gh pr create failed: network unreachable");
		};
		const client = new GitHubClient("owner/repo", exec);
		await expect(client.openDraftPr({ branch: "fix", base: "main", title: "t", body: "b" })).rejects.toThrow("network");
	});
});

describe("rendering helpers", () => {
	it("renders comments as author-prefixed lines", () => {
		expect(
			renderComments({
				number: 1,
				title: "t",
				body: "",
				comments: [
					{ author: "alice", body: "first" },
					{ author: "bob", body: "second" },
				],
			}),
		).toEqual(["@alice: first", "@bob: second"]);
	});

	it("builds a PR body with fixes marker and diff stat", () => {
		const body = prBody({ issue: 42, summary: "guard empty input", stat: " src/x.ts | 2 +", runId: "run-1" });
		expect(body).toContain("Automated fix for #42");
		expect(body).toContain("Fixes #42");
		expect(body).toContain("src/x.ts | 2 +");
		expect(body).toContain("never merged automatically");
	});
});
