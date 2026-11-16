/**
 * `create_issue` tool: creates a GitHub issue through the gh CLI behind a
 * mandatory confirmation gate. The gate lives here, not in the prompt: until
 * the model passes `confirm: true` — which the issue-assistant skill only sets
 * after the user explicitly approved the rendered preview — the tool refuses
 * to execute and no gh call is made.
 */

import { Type } from "typebox";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { defineTool } from "@earendil-works/pi-coding-agent";

interface CreateIssueDetails {
	created: boolean;
	url?: string;
}
import { ghExec, type GhExec } from "../github/api.ts";

const CONFIRMATION_MESSAGE =
	"Refused: create_issue requires explicit user confirmation. " +
	"Show the user the full issue preview (title, body, labels) and ask them to approve it. " +
	"Only pass confirm: true after the user explicitly confirms that exact content. " +
	"If the user asked for changes, revise the preview and confirm again.";

export interface CreateIssueDeps {
	/** gh CLI runner; injectable so tests run without gh or network. */
	exec?: GhExec;
}

/** Parse the issue URL out of `gh issue create` output. */
function parseIssueUrl(output: string): string {
	const url = output.trim().split("\n").find((line) => line.startsWith("http"));
	if (!url) throw new Error(`gh issue create returned no URL: ${output.trim()}`);
	return url;
}

/** Run `gh issue create` and return the new issue URL. */
export async function runGhIssueCreate(
	deps: { exec: GhExec },
	input: { title: string; body: string; labels: string[] },
): Promise<string> {
	const args = ["issue", "create", "--title", input.title, "--body-file", "-"];
	for (const label of input.labels) {
		args.push("--label", label);
	}
	const output = await deps.exec(args, input.body);
	return parseIssueUrl(output);
}

/** Build the `create_issue` tool. */
export function createIssueTool(deps: CreateIssueDeps = {}) {
	const exec = deps.exec ?? ghExec();
	return defineTool({
		name: "create_issue",
		label: "Create Issue",
		description:
			"Create a GitHub issue in the current repository. " +
			"The body must already contain the structured template (reproduction steps, expected behavior, actual behavior). " +
			"HARD GATE: the tool refuses to run unless confirm is exactly true, which you may only pass after the user " +
			"explicitly approved the rendered issue preview. Never create an issue the user has not seen and approved.",
		parameters: Type.Object({
			title: Type.String({ description: "Issue title" }),
			body: Type.String({
				description: "Full issue body following the template: reproduction steps, expected behavior, actual behavior",
			}),
			labels: Type.Optional(
				Type.Array(Type.String({ description: "Label name, e.g. bug or feature" }), {
					description: "Labels to apply. Default: none.",
				}),
			),
			confirm: Type.Boolean({
				description: "Must be true. Only set true after the user explicitly approved the exact issue preview.",
			}),
		}),

		async execute(_toolCallId, params): Promise<AgentToolResult<CreateIssueDetails>> {
			// Tool params are model output, so the gate is re-checked at runtime:
			// schema validation alone cannot stop a model that fills confirm eagerly.
			if (params.confirm !== true) {
				return {
					isError: true,
					content: [{ type: "text", text: CONFIRMATION_MESSAGE }],
					details: { created: false },
				};
			}
			const labels = (params.labels ?? []).map((label) => label.trim()).filter((label) => label.length > 0);
			try {
				const url = await runGhIssueCreate({ exec }, { title: params.title, body: params.body, labels });
				return {
					content: [
						{
							type: "text",
							text:
								`Issue created: ${url}\n\n` +
								"To hand this bug to IssuePilot for an automated fix, comment @issuepilot on it " +
								"(or it will be claimed automatically if the trigger label rules apply).",
						},
					],
					details: { created: true, url },
				};
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return {
					isError: true,
					content: [{ type: "text", text: `Issue creation failed: ${message}` }],
					details: { created: false },
				};
			}
		},
	});
}
