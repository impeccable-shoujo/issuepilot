import { describe, expect, it } from "vitest";
import { createIssueTool } from "../src/tools/create-issue.ts";
import type { GhExec } from "../src/github/api.ts";

/** GhExec stub that records the gh invocation and returns a canned URL. */
function stubExec() {
	const calls: Array<{ args: string[]; stdin?: string }> = [];
	const exec: GhExec = (args, stdin) => {
		calls.push({ args, stdin });
		return Promise.resolve("https://github.com/owner/repo/issues/7\n");
	};
	return { calls, exec };
}

describe("create_issue confirmation gate", () => {
	it("refuses without executing gh when confirm is missing", async () => {
		const { calls, exec } = stubExec();
		const tool = createIssueTool({ exec });
		const result = await tool.execute("t1", {
			title: "Search hangs",
			body: "Reproduction steps: ...\nExpected: ...\nActual: ...",
		});
		expect(result.isError).toBe(true);
		expect(result.content[0]).toMatchObject({ type: "text" });
		expect((result.content[0] as { text: string }).text).toContain("confirm");
		expect(calls).toHaveLength(0);
	});

	it("refuses when confirm is false and does not execute gh", async () => {
		const { calls, exec } = stubExec();
		const tool = createIssueTool({ exec });
		const result = await tool.execute("t1", {
			title: "Search hangs",
			body: "Reproduction steps: ...",
			confirm: false,
		});
		expect(result.isError).toBe(true);
		expect(result.details).toEqual({ created: false });
		expect(calls).toHaveLength(0);
	});

	it("creates the issue once the user confirmed, with body via stdin", async () => {
		const { calls, exec } = stubExec();
		const tool = createIssueTool({ exec });
		const result = await tool.execute("t1", {
			title: "Search hangs",
			body: "Reproduction steps: type in search\nExpected: results show\nActual: UI freezes",
			confirm: true,
		});
		expect(result.isError).toBeUndefined();
		expect(result.details).toEqual({ created: true, url: "https://github.com/owner/repo/issues/7" });
		expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("issues/7") });
		expect(calls).toHaveLength(1);
		expect(calls[0].args).toEqual(["issue", "create", "--title", "Search hangs", "--body-file", "-"]);
		expect(calls[0].stdin).toContain("Actual: UI freezes");
	});

	it("passes each label as a separate --label flag and trims empties", async () => {
		const { calls, exec } = stubExec();
		const tool = createIssueTool({ exec });
		await tool.execute("t1", {
			title: "t",
			body: "b",
			labels: ["bug", "  feature  ", ""],
			confirm: true,
		});
		const labelArgs = calls[0].args.filter((arg, i) => calls[0].args[i - 1] === "--label");
		expect(labelArgs).toEqual(["bug", "feature"]);
	});

	it("reports gh failures as tool errors instead of throwing", async () => {
		const exec: GhExec = () => Promise.reject(new Error("gh issue create failed: not logged in"));
		const tool = createIssueTool({ exec });
		const result = await tool.execute("t1", { title: "t", body: "b", confirm: true });
		expect(result.isError).toBe(true);
		expect(result.details).toEqual({ created: false });
		expect((result.content[0] as { text: string }).text).toContain("not logged in");
	});
});
