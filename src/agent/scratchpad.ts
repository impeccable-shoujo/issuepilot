/**
 * Run-internal scratchpad (memory plan phase 2): two dedicated tools the agent
 * uses to persist confirmed conclusions to `.issuepilot/notes.md` inside the
 * worktree — project facts, ruled-out hypotheses, root cause and key paths.
 * The file starts empty every run (fresh clone), survives compaction because
 * the agent can read it back, is capped in size, and is never committed: the
 * worker excludes it from the delivered diff. The generic `write` tool is not
 * replaced, so the cap check happens before every scratchpad write here.
 */

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** Reserved untracked path inside the agent worktree; excluded from delivery. */
export const SCRATCHPAD_PATH = ".issuepilot/notes.md";

/** Hard cap per write and per file; over-cap writes are rejected, not truncated. */
export const SCRATCHPAD_MAX_CHARS = 4000;

/** Tool names registered for the scratchpad; also appended to the session allowlist. */
export const SCRATCHPAD_TOOL_NAMES = ["scratchpad_read", "scratchpad_write"] as const;

const CAP_NOTE = `The scratchpad is capped at ${SCRATCHPAD_MAX_CHARS} characters; this write was rejected, so the file is unchanged. Rewrite shorter, or drop stale notes first.`;

/** Delete the scratchpad file, resetting it for a new run. */
export async function resetScratchpad(worktree: string): Promise<void> {
	await rm(join(worktree, SCRATCHPAD_PATH), { force: true });
}

/** Character count of the current scratchpad content, or undefined when absent. */
export async function scratchpadChars(worktree: string): Promise<number | undefined> {
	try {
		return (await readFile(join(worktree, SCRATCHPAD_PATH), "utf8")).length;
	} catch {
		return undefined;
	}
}

/** The `scratchpad_read` and `scratchpad_write` tool definitions for `worktree`. */
export function createScratchpadTools(worktree: string): ToolDefinition[] {
	const file = join(worktree, SCRATCHPAD_PATH);
	const readTool = defineTool({
		name: "scratchpad_read",
		label: "Scratchpad read",
		description:
			`Read your run-internal scratchpad (${SCRATCHPAD_PATH}). It holds confirmed project facts, ruled-out hypotheses, and root-cause notes. ` +
			"Read it back after context compaction; it starts empty each run and is never committed.",
		promptSnippet: `scratchpad_read(): read your notepad at ${SCRATCHPAD_PATH}`,
		annotations: { readOnlyHint: true },
		parameters: Type.Object({}),
		async execute() {
			let content: string;
			try {
				content = await readFile(file, "utf8");
			} catch {
				content = "";
			}
			const text = content.length > 0 ? content : "(scratchpad is empty)";
			return { content: [{ type: "text", text }], details: { chars: content.length } };
		},
	});
	const writeTool = defineTool({
		name: "scratchpad_write",
		label: "Scratchpad write",
		description:
			`Replace the whole content of your run-internal scratchpad (${SCRATCHPAD_PATH}). ` +
			`Keep it under ${SCRATCHPAD_MAX_CHARS} characters: confirmed facts (test/setup commands, framework and directory conventions), ` +
			"hypotheses you ruled out and why, and the root-cause conclusion with key file paths. Never put issue text, secrets, or full diffs here.",
		promptSnippet: `scratchpad_write(content): replace your notepad at ${SCRATCHPAD_PATH}`,
		parameters: Type.Object({
			content: Type.String({ description: `The new scratchpad content, up to ${SCRATCHPAD_MAX_CHARS} characters` }),
		}),
		async execute(_toolCallId, params) {
			if (params.content.length > SCRATCHPAD_MAX_CHARS) {
				return {
					isError: true,
					content: [{ type: "text", text: CAP_NOTE }],
					details: { chars: params.content.length, rejected: true },
				};
			}
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, params.content, "utf8");
			return {
				content: [{ type: "text", text: `Scratchpad saved (${params.content.length} chars).` }],
				details: { chars: params.content.length, rejected: false },
			};
		},
	});
	return [readTool, writeTool];
}
